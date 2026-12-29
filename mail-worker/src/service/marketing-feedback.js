// Postal v3 signs the original HTTP body with a SHA-256 RSA signature.
// The trusted JWK is pinned by the owner, NOT supplied by inbound requests.
import { processFeedback } from './marketing-queue.js';
export async function verifyPostal(body, signature, kid, pinned) {
  try {
    const jwk=typeof pinned==='string'?JSON.parse(pinned):pinned;
    if(!jwk||jwk.kty!=='RSA'||!jwk.n||jwk.kid!==kid||!signature||signature.length>2048) return false;
    const key=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,Uint8Array.from(atob(signature),x=>x.charCodeAt(0)),new TextEncoder().encode(body));
  } catch {return false;}
}
export async function ingestPostal(db,body,signature,kid,pinned) {
  if(!await verifyPostal(body,signature,kid,pinned)) return false;
  return await processFeedback(db,JSON.parse(body));
}

// Installation-specific callback capability prevents another tenant of a shared
// Postal signing service from triggering this queue's account-wide alerts.
async function callbackKey(env){
  if(!env.jwt_secret||!env.admin)throw new Error('missing installation identity');
  return crypto.subtle.importKey('raw',new TextEncoder().encode(env.jwt_secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}
const callbackInput=env=>new TextEncoder().encode('cloud-mail-marketing-postal-v1:'+env.admin);
export async function callbackToken(env){
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',await callbackKey(env),callbackInput(env))),x=>x.toString(16).padStart(2,'0')).join('');
}
export async function validCallbackToken(env,token){
  try{
    if(!/^[0-9a-f]{64}$/.test(token))return false;
    return crypto.subtle.verify('HMAC',await callbackKey(env),Uint8Array.from(token.match(/../g),v=>parseInt(v,16)),callbackInput(env));
  }catch{return false;}
}
