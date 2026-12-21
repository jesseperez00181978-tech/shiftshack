// Protected preview only. Short-lived Android Publisher OAuth token stays server-side.
// Never acknowledge a real subscription or grant production access in this harness.
const product = 'shiftstack_premium';
const root = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.jesseperez.shiftstack/purchases/';
export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  if (req.method !== 'POST') return res.status(405).json({active:false});
  const bearer = process.env.PLAY_TEST_PUBLISHER_ACCESS_TOKEN;
  if (process.env.VERCEL_ENV !== 'preview' || !bearer ||
      process.env.SHIFTSTACK_PLAY_TEST !== 'true') return res.status(503).json({active:false});
  const token = req.body?.purchaseToken;
  if (!req.headers['content-type']?.startsWith('application/json') ||
      typeof token !== 'string' || !/^[a-zA-Z0-9._~-]{10,2048}$/.test(token))
    return res.status(400).json({active:false});
  const headers = { Authorization: 'Bearer '+bearer, 'Content-Type':'application/json' };
  const read = async () => {
    const response = await fetch(root+'subscriptionsv2/tokens/'+encodeURIComponent(token),
      {headers,cache:'no-store',redirect:'error'});
    if (!response.ok) throw Error('Play unavailable');
    return response.json();
  };
  const entitled = data => data.testPurchase != null &&
    ['SUBSCRIPTION_STATE_ACTIVE','SUBSCRIPTION_STATE_IN_GRACE_PERIOD','SUBSCRIPTION_STATE_CANCELED'].includes(data.subscriptionState) &&
    data.lineItems?.some(item=>item.productId===product && Date.parse(item.expiryTime)>Date.now());
  try {
    let data = await read();
    if (!entitled(data)) return res.status(200).json({active:false});
    if (data.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
      const ack = await fetch(root+'subscriptions/'+product+'/tokens/'+encodeURIComponent(token)+':acknowledge',
        {method:'POST',headers,body:'{}',redirect:'error'});
      if (!ack.ok) throw Error('Play acknowledgement failed');
      data = await read();
    }
    return res.status(200).json({active:!!entitled(data) &&
      data.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'});
  } catch {
    return res.status(503).json({active:false});
  }
}
