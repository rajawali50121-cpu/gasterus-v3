'use strict';
const OWNER_API='/admin-api/owner';
const currentPassword=document.getElementById('currentPassword');
const startButton=document.getElementById('startButton');
const confirmButton=document.getElementById('confirmButton');
const finishButton=document.getElementById('finishButton');
const setupSection=document.getElementById('setupSection');
const recoverySection=document.getElementById('recoverySection');
const secretValue=document.getElementById('secretValue');
const totpConfirmCode=document.getElementById('totpConfirmCode');
const recoveryCodes=document.getElementById('recoveryCodes');
const message=document.getElementById('message');
let busy=false;

async function post(path,payload){
  const csrf=sessionStorage.getItem('ownerCsrfToken');
  if(!csrf)throw new Error('Token keamanan sesi tidak tersedia. Silakan login ulang.');
  const response=await fetch(OWNER_API+path,{
    method:'POST',credentials:'same-origin',cache:'no-store',
    headers:{'content-type':'application/json',accept:'application/json','x-csrf-token':csrf},
    body:JSON.stringify(payload),
    signal:AbortSignal.timeout(15000)
  });
  const result=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(result?.error?.message||'Permintaan MFA gagal.');
  return result?.data;
}
startButton.addEventListener('click',async()=>{
  if(busy)return;
  busy=true;message.textContent='';startButton.disabled=true;
  try{
    const result=await post('/mfa/enroll/start',{currentPassword:currentPassword.value});
    secretValue.textContent=result.secret;
    setupSection.hidden=false;
    currentPassword.value='';
    document.getElementById('startSection').hidden=true;
    totpConfirmCode.focus();
  }catch(error){message.textContent=error.message||'Enrollment tidak tersedia.';}
  finally{busy=false;startButton.disabled=false;}
});
confirmButton.addEventListener('click',async()=>{
  if(busy)return;
  busy=true;message.textContent='';confirmButton.disabled=true;
  try{
    const result=await post('/mfa/enroll/confirm',{code:totpConfirmCode.value.trim()});
    if(!Array.isArray(result?.recoveryCodes)||result.recoveryCodes.length!==10)throw new Error('Recovery codes tidak lengkap. Jangan lanjutkan sebelum menghubungi administrator.');
    recoveryCodes.replaceChildren();
    for(const code of result.recoveryCodes){const item=document.createElement('li');item.textContent=code;recoveryCodes.append(item);}
    setupSection.hidden=true;recoverySection.hidden=false;
    message.textContent='MFA OWNER aktif. Simpan recovery codes sebelum melanjutkan.';
  }catch(error){message.textContent=error.message||'Verifikasi TOTP gagal.';}
  finally{busy=false;confirmButton.disabled=false;}
});
finishButton.addEventListener('click',()=>{
  sessionStorage.removeItem('ownerCsrfToken');
  location.assign('owner-v2.html');
});
