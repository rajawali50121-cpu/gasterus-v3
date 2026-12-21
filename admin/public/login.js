'use strict';
const form=document.getElementById('loginForm'),username=document.getElementById('username'),password=document.getElementById('password'),totpCode=document.getElementById('totpCode'),recoveryCode=document.getElementById('recoveryCode'),button=document.getElementById('loginButton'),message=document.getElementById('loginMessage'),existingSession=document.getElementById('existingSession');
const OWNER_API='/admin-api/owner';
let navigating=false;

async function readOwnerSession(){
  const response=await fetch(OWNER_API+'/me',{
    credentials:'same-origin',
    cache:'no-store',
    headers:{accept:'application/json'},
    signal:AbortSignal.timeout(12000)
  });
  if(!response.ok)return null;
  const payload=await response.json().catch(()=>null);
  const data=payload?.data;
  if(!data?.csrfToken||!data?.user?.roles?.includes('OWNER'))return null;
  return data;
}
function openPanel(){
  if(navigating)return;
  navigating=true;
  location.assign('owner-v2.html');
}

form.addEventListener('submit',async event=>{
  event.preventDefault();
  if(navigating)return;
  message.textContent='';
  button.disabled=true;
  button.textContent='Memverifikasi…';
  try{
    const response=await fetch(OWNER_API+'/login',{
      method:'POST',
      credentials:'same-origin',
      cache:'no-store',
      headers:{'content-type':'application/json',accept:'application/json'},
      body:JSON.stringify({username:username.value.trim(),password:password.value,totpCode:totpCode.value.trim(),recoveryCode:recoveryCode.value.trim()}),
      signal:AbortSignal.timeout(15000)
    });
    const payload=await response.json().catch(()=>null);
    if(!response.ok)throw new Error(payload?.error?.message||'Login gagal.');
    if(!payload?.data?.user?.roles?.includes('OWNER'))throw new Error('Akun tidak memiliki akses OWNER.');
    if(payload?.data?.csrfToken)sessionStorage.setItem('ownerCsrfToken',payload.data.csrfToken);
    if(payload.data.user.mfaEnabled!==true||payload.data.user.mfaRecoveryRequired===true){password.value='';location.assign('mfa-enroll.html');return;}

    const session=await readOwnerSession();
    if(!session)throw new Error('Login diterima, tetapi sesi OWNER tidak terbaca. Status HTTP /me tidak mengonfirmasi sesi. Periksa kembali koneksi admin.');
    password.value='';
    openPanel();
  }catch(error){
    const timedOut=error?.name==='TimeoutError'||error?.name==='AbortError';
    message.textContent=timedOut?'Server admin tidak merespons. Periksa koneksi lalu coba lagi.':(error.message||'Layanan login tidak tersedia.');
  }finally{
    if(!navigating){
      button.disabled=false;
      button.textContent='MASUK KE PANEL';
    }
  }
});

// A valid existing session is offered as a manual action. Never auto-navigate
// from this page: /me may be healthy while a dashboard data endpoint is not.
readOwnerSession().then(session=>{
  if(existingSession)existingSession.hidden=!session;
}).catch(()=>{if(existingSession)existingSession.hidden=true});
