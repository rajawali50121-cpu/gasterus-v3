import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { query, tx } from './db.js';
import { AppError, assert } from './errors.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { audit } from './audit.js';
import { createMemberNotification } from './notifications.js';
import { fingerprintWalletRequest, MONEY_CURRENCY, recordMoneyEvent } from './money.js';
import { enforceResponsiblePlay } from './responsible-play.js';
import { danaConfigured, generateQris } from './qris-dana.js';

// ============================================================================
// QRIS deposit orders — DANA may confirm a dynamic QR payment by signed webhook.
// Both AUTO and MANUAL payment modes keep the wallet request pending until an
// Owner approves it; provider confirmation alone must never credit member funds.
// ============================================================================
const MIN_AMOUNT=10_000;
const MAX_AMOUNT=200_000_000;

/**
 * Generate QRIS EMVCo payload for MANUAL mode
 * Creates a scannable QR code compatible with most Indonesian e-wallets/banks
 * @param {Object} params
 * @param {number} params.amount - Deposit amount
 * @param {string} params.orderId - Order ID for reference
 * @param {string} params.providerRef - Provider reference
 * @param {string} params.memberUsername - Member username
 * @returns {string} EMVCo QRIS payload string
 */
function generateQrisEmvcoPayload({ amount, orderId, providerRef, memberUsername }) {
  // EMVCo QRIS format for domestic transactions
  const amountStr = String(amount);
  const amountField = `5502${amountStr.length.toString().padStart(2, '0')}${amountStr}`;
  const countryCode = '5802ID';
  const merchantName = `5911GASTERUS`;
  const merchantCity = `6008JAKARTA`;
  const additionalData = `62${(15 + providerRef.length).toString().padStart(2, '0')}0112${providerRef}`;

  // Build payload with CRC
  const payload = `000201010212${amountField}${countryCode}${merchantName}${merchantCity}${additionalData}6304`;
  const crc = calculateCrc16Ccitt(payload);
  return payload + crc;
}

/**
 * Calculate CRC16 CCITT for EMVCo QR payload
 * @param {string} data - Payload string without CRC
 * @returns {string} 4-character hex CRC
 */
function calculateCrc16Ccitt(data) {
  let crc = 0xFFFF;
  for (let i = 0; i < data.length; i++) {
    crc ^= data.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if (crc & 0x8000) {
        crc = (crc << 1) ^ 0x1021;
      } else {
        crc = crc << 1;
      }
      crc &= 0xFFFF;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function manualQrImageForDeposit(amount,method,fallbackImage){
  if(method){
    assert(amount>=Number(method.min_amount)&&amount<=Number(method.max_amount),400,
      `Nominal QRIS manual harus antara Rp ${Number(method.min_amount).toLocaleString('id-ID')} dan Rp ${Number(method.max_amount).toLocaleString('id-ID')}.`,
      'QRIS_MANUAL_AMOUNT_OUT_OF_RANGE');
  }
  const image=method?.qr_image||fallbackImage||null;
  assert(image,503,'QRIS manual belum dikonfigurasi. Pembayaran tidak dapat dilanjutkan.','QRIS_MANUAL_NOT_CONFIGURED');
  return image;
}

function qrisImageForMode(mode,providerQrImage,manualQrImage){
  if(mode==='AUTO'&&typeof providerQrImage==='string')return providerQrImage.trim()||null;
  if(mode==='MANUAL'&&typeof manualQrImage==='string')return manualQrImage.trim()||null;
  return null;
}

function qrisOutput(r,extra={}){
  return{
    orderId:r.id,
    walletRequestId:r.wallet_request_id,
    amount:Number(r.amount),
    currency:r.currency||MONEY_CURRENCY,
    status:r.status,
    settleMode:r.settle_mode,
    qrPayload:r.qr_payload||null,
    qrImage:r.qr_image||null,
    providerReference:r.provider_ref||null,
    expiresAt:r.expires_at,
    paidAt:r.paid_at||null,
    ...extra
  };
}

export async function createQrisDeposit(session,input,ip=''){
  const amount=Number(input.amount);
  const requestKey=String(input.idempotencyKey||'').trim().slice(0,120);
  assert(Number.isSafeInteger(amount)&&amount>=MIN_AMOUNT&&amount<=MAX_AMOUNT,400,'Nominal deposit harus antara 10.000 dan 200.000.000.','QRIS_AMOUNT_INVALID');
  assert(requestKey.length>=16,400,'Idempotency key transaksi tidak valid. Muat ulang halaman dan coba lagi.','WALLET_IDEMPOTENCY_REQUIRED');
  const expiresAt=new Date(Date.now()+config.qrisOrderTtlMinutes*60_000);
  return tx(async client=>{
    const member=(await client.query(`SELECT id,username,status FROM users WHERE id=$1 FOR UPDATE`,[session.userId])).rows[0];
    assert(member&&member.status==='ACTIVE',403,'Akun tidak aktif.','ACCOUNT_INACTIVE');
    const duplicate=(await client.query(`SELECT * FROM qris_deposit_orders WHERE member_id=$1 AND request_key=$2`,[session.userId,requestKey])).rows[0];
    if(duplicate)return qrisOutput(duplicate,{duplicate:true});

    await enforceResponsiblePlay(session.userId,{kind:'DEPOSIT',amount,sessionCreatedAt:session.createdAt,client});

    // Linked wallet request keeps riwayat + admin dashboard consistent. In AUTO
    // mode the webhook settles this row; in MANUAL mode admins approve it as usual.
    const walletId=randomUUID();
    const paymentSnapshot={methodType:'QRIS',name:'QRIS',integrationMode:'MANUAL',currency:MONEY_CURRENCY};
    const fingerprint=fingerprintWalletRequest({requestType:'DEPOSIT',amount,paymentMethodId:null,referenceNumber:null,payoutSnapshot:null});
    await client.query(`INSERT INTO wallet_requests(id,member_id,request_type,amount,currency,payment_snapshot,request_key,request_fingerprint,funds_state)
      VALUES($1,$2,'DEPOSIT',$3,$4,$5::jsonb,$6,$7,'NONE')`,[walletId,session.userId,amount,MONEY_CURRENCY,JSON.stringify(paymentSnapshot),requestKey,fingerprint]);
    await recordMoneyEvent(client,{walletRequestId:walletId,memberId:session.userId,eventType:'DEPOSIT_REQUESTED',amount,currency:MONEY_CURRENCY,actorId:session.userId,metadata:{channel:'QRIS'}});

    const orderId=randomUUID();
    const providerRef=`GSTR-${orderId}`;
    let qrPayload=null,qrImage=null,merchantTransId=null,mode='MANUAL';
    if(danaConfigured()){
      try{
        const gen=await generateQris({amount,partnerReference:providerRef,remarks:`Deposit ${member.username}`});
        qrPayload=gen.qrPayload;qrImage=gen.qrImage;merchantTransId=gen.merchantTransId;mode='AUTO';
      }catch(error){
        logger.error('QRIS provider generate failed, degrading to MANUAL mode',{error:error.message,orderId});
      }
    }
    // AUTO must use only the image returned by the payment provider.
    // MANUAL may display the configured shared merchant QR, but remains
    // explicitly manual and can only be credited after Owner verification.
    let manualQrImage=null;
    if(mode==='MANUAL'){
      const pm=(await client.query(`SELECT qr_image,min_amount,max_amount FROM payment_methods WHERE method_type='QRIS' AND is_active=TRUE ORDER BY sort_order LIMIT 1`)).rows[0];
      manualQrImage=manualQrImageForDeposit(amount,pm,config.qrisStaticImageUrl);
    }
    const finalizedPaymentSnapshot={
      methodType:'QRIS',
      name:mode==='AUTO'?'QRIS (Otomatis)':'QRIS (Manual - menunggu verifikasi Owner)',
      integrationMode:mode==='AUTO'?'PROVIDER':'MANUAL',
      ...(mode==='AUTO'?{providerCode:'DANA'}:{}),
      currency:MONEY_CURRENCY
    };
    await client.query('UPDATE wallet_requests SET payment_snapshot=$1::jsonb WHERE id=$2',
      [JSON.stringify(finalizedPaymentSnapshot),walletId]);
    if(!qrPayload){
      // Generate QRIS EMVCo payload for MANUAL mode (no DANA API needed)
      qrPayload = generateQrisEmvcoPayload({ amount, orderId, providerRef, memberUsername: member.username });
    }

    await client.query(`INSERT INTO qris_deposit_orders(id,member_id,wallet_request_id,amount,currency,request_key,provider_code,provider_ref,merchant_trans_id,qr_payload,qr_image,status,settle_mode,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,'DANA',$7,$8,$9,$10,'WAITING',$11,$12)`,
      [orderId,session.userId,walletId,amount,MONEY_CURRENCY,requestKey,providerRef,merchantTransId,qrPayload,qrisImageForMode(mode,qrImage,manualQrImage),mode,expiresAt]);
    await audit({actorId:session.userId,actorRole:'MEMBER',action:'QRIS_DEPOSIT_ORDER_CREATED',targetType:'QRIS_ORDER',targetId:orderId,details:{walletRequestId:walletId,amount,mode,providerRef},ip,client});
    const row=(await client.query('SELECT * FROM qris_deposit_orders WHERE id=$1',[orderId])).rows[0];
    return qrisOutput(row,{duplicate:false});
  },{isolation:'SERIALIZABLE'});
}

export function qrisMemberStatus(orderStatus,walletStatus){
  const walletState=String(walletStatus||'').toUpperCase();
  const balanceCredited=walletState==='APPROVED';
  const terminalWalletState=['REJECTED','FAILED','CANCELLED'].includes(walletState);
  return{
    status:balanceCredited?'PAID':(terminalWalletState?walletState:(orderStatus==='PAID'?'AWAITING_OWNER_APPROVAL':orderStatus)),
    balanceCredited
  };
}

export async function qrisOrderStatus(session,orderId){
  const {rows}=await query(`SELECT o.*,w.status AS w_status FROM qris_deposit_orders o JOIN wallet_requests w ON w.id=o.wallet_request_id WHERE o.id=$1 AND o.member_id=$2`,[orderId,session.userId]);
  const r=rows[0];
  assert(r,404,'Transaksi QRIS tidak ditemukan.','QRIS_ORDER_NOT_FOUND');
  if(r.status==='WAITING'&&new Date(r.expires_at)<new Date()){
    await query(`UPDATE qris_deposit_orders SET status='EXPIRED',updated_at=now() WHERE id=$1 AND status='WAITING'`,[orderId]);
    r.status='EXPIRED';
  }
  return{
    orderId:r.id,
    ...qrisMemberStatus(r.status,r.w_status),
    settleMode:r.settle_mode,
    amount:Number(r.amount),
    paidAt:r.paid_at||null
  };
}

// Raw body reader for webhook signature verification.
export async function rawBody(request,limit=65_536){
  const chunks=[];let size=0;
  for await(const chunk of request){size+=chunk.length;if(size>limit)throw new AppError(413,'Ukuran permintaan terlalu besar.','PAYLOAD_TOO_LARGE');chunks.push(chunk);}
  return Buffer.concat(chunks);
}

async function recordQrisProviderPayment(client,order,partnerRef,payload){
  // Provider confirmation records payment receipt only. The wallet remains PENDING
  // and the member balance is credited exclusively by the Owner approval flow.
  await client.query(`UPDATE wallet_requests
    SET provider_code=$1,provider_reference=$2,provider_status='CONFIRMED',updated_at=now()
    WHERE id=$3`,[order.provider_code,partnerRef,order.wallet_request_id]);
  await client.query(`UPDATE qris_deposit_orders
    SET status='PAID',paid_at=COALESCE(paid_at,now()),raw_notify=$2::jsonb,updated_at=now()
    WHERE id=$1`,[order.id,JSON.stringify(payload).slice(0,20_000)]);
}

export const __qris=Object.freeze({qrisMemberStatus,recordQrisProviderPayment,qrisImageForMode,manualQrImageForDeposit});

const PAID_STATUSES=new Set(['PAID','SUCCESS','SETTLED','PAY_SUCCESS','FINISH','00']);

export async function handleQrisNotify(rawBodyBuffer,headers,dependencies={}){
  const secret=dependencies.secret??config.danaWebhookSecret;
  const transaction=dependencies.transaction??tx;
  const writeMoneyEvent=dependencies.recordMoneyEvent??recordMoneyEvent;
  const notifyMember=dependencies.createMemberNotification??createMemberNotification;
  const writeAudit=dependencies.audit??audit;
  assert(secret,503,'Webhook QRIS belum dikonfigurasi.','QRIS_WEBHOOK_NOT_CONFIGURED');
  const provided=String(headers['x-signature']||'');
  assert(provided,401,'Signature webhook wajib disertakan.','QRIS_SIGNATURE_MISSING');
  const expected=createHmac('sha256',secret).update(rawBodyBuffer).digest('hex');
  const a=Buffer.from(provided),b=Buffer.from(expected);
  assert(a.length===b.length&&timingSafeEqual(a,b),401,'Signature webhook tidak valid.','QRIS_SIGNATURE_INVALID');
  let payload;
  try{payload=JSON.parse(rawBodyBuffer.toString('utf8'));}catch{throw new AppError(400,'Format JSON tidak valid.','INVALID_JSON');}
  const partnerRef=String(payload.partnerReferenceNo||payload.partnerReference||payload.reference||'');
  const amount=Math.round(Number(payload.amount?.value??payload.amount));
  const status=String(payload.status||payload.resultStatus||payload.transactionStatus||'').toUpperCase();
  assert(partnerRef&&Number.isSafeInteger(amount)&&amount>0,400,'Payload webhook tidak valid.','QRIS_NOTIFY_INVALID');
  if(!PAID_STATUSES.has(status))return{ok:true,ignored:status||'UNKNOWN'};
  return transaction(async client=>{
    const order=(await client.query(`SELECT o.*,w.status AS w_status FROM qris_deposit_orders o JOIN wallet_requests w ON w.id=o.wallet_request_id WHERE o.provider_ref=$1 FOR UPDATE`,[partnerRef])).rows[0];
    if(!order)return{ok:true,unknown:true};
    if(order.status==='PAID'||order.w_status==='APPROVED')return{ok:true,duplicate:true};
    assert(order.settle_mode==='AUTO',409,'Order QRIS ini bukan transaksi provider otomatis.','QRIS_ORDER_NOT_PROVIDER_MANAGED');
    assert(order.w_status==='PENDING',409,'Pengajuan deposit tidak lagi menunggu persetujuan.','QRIS_WALLET_REQUEST_NOT_PENDING');
    assert(Number(order.amount)===amount,409,'Nominal webhook tidak sesuai dengan transaksi.','PAYMENT_EVENT_AMOUNT_MISMATCH');
    const walletId=order.wallet_request_id;
    await recordQrisProviderPayment(client,order,partnerRef,payload);
    await writeMoneyEvent(client,{walletRequestId:walletId,memberId:order.member_id,eventType:'DEPOSIT_PAYMENT_CONFIRMED',amount,currency:order.currency||MONEY_CURRENCY,actorId:null,metadata:{providerRef:partnerRef,providerCode:order.provider_code,awaitingOwnerApproval:true}});
    await notifyMember(client,{memberId:order.member_id,type:'SYSTEM',title:'Pembayaran QRIS Diterima',message:`Pembayaran sebesar IDR ${amount.toLocaleString('id-ID')} telah diterima dan sedang menunggu persetujuan Owner. Saldo belum bertambah.`,amount,referenceType:'WALLET_REQUEST',referenceId:walletId,actionUrl:'history.html',priority:'HIGH',metadata:{providerRef:partnerRef,awaitingOwnerApproval:true,balanceCredited:false}});
    await writeAudit({actorRole:'SYSTEM',action:'QRIS_PAYMENT_CONFIRMED_AWAITING_OWNER_APPROVAL',targetType:'QRIS_ORDER',targetId:order.id,details:{walletRequestId:walletId,amount,providerRef:partnerRef,balanceCredited:false}});
    return{ok:true,awaitingOwnerApproval:true,balanceCredited:false};
  },{isolation:'SERIALIZABLE'});
}