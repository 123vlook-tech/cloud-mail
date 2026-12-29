export function feedbackConfigured(env) {
  try {
    const origin = new URL(env.marketing_public_origin);
    const key=JSON.parse(env.marketing_postal_jwk);
    return origin.protocol==='https:' && origin.origin===env.marketing_public_origin && key.kty==='RSA' && !!key.n && !!key.kid;
  } catch {return false;}
}
export const liveConfigured=env=>env.marketing_queue_enabled==='true'&&feedbackConfigured(env);
