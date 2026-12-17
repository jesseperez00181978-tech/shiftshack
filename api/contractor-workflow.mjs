// Private US sandbox only; no live payments or public account creation.
const BRANCH='feature/shiftstack-marketplace-stripe-integration-20261215';
const PLATFORM='acct_1UVdbiIdIRk55qfJ';
const SUPABASE='https://pvhidpvbsjubrngtharl.supabase.co';
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const acct=v=>typeof v==='string'&&/^acct_[A-Za-z0-9]{8,}$/.test(v);
const ready=()=>process.env.VERCEL_ENV==='preview'&&process.env.VERCEL_GIT_COMMIT_REF===BRANCH&&process.env.CONTRACTOR_PAYMENTS_ENABLED==='true'&&process.env.SHIFTSTACK_MARKETPLACE_LIVE_ENABLED==='true'&&/^sk_test_/.test(process.env.STRIPE_SECRET_KEY||'')&&process.env.SHIFTSTACK_SUPABASE_URL===SUPABASE&&!!process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY&&/^[a-f0-9]{64}$/.test(process.env.SHIFTSTACK_LEDGER_TOKEN||'');
class WorkflowError extends Error {constructor(message,status=409){super(message);this.status=status}}
async function actor(header){
 if(typeof header!=='string'||header.length>4096||!/^Bearer [A-Za-z0-9_.-]+$/.test(header))return null;
 const r=await fetch(SUPABASE+'/auth/v1/user',{headers:{apikey:process.env.SHIFTSTACK_SUPABASE_PUBLISHABLE_KEY,Authorization:header},cache:'no-store'});
 if(!r.ok)return null;const u=await r.json();return uuid(u.id)&&u.email_confirmed_at&&!u.is_anonymous?u.id:null;
}
async function workflow(userId,postId,action,data={}){
 const r=await fetch(SUPABASE+'/functions/v1/shiftstack-sandbox-payments/workflow',{method:'POST',headers:{Authorization:'Bearer '+process.env.SHIFTSTACK_LEDGER_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({userId,postId,action,data})});
 const x=await r.json().catch(()=>({}));if(!r.ok){if(r.status===409&&typeof x.error==='string')throw new WorkflowError(x.error);throw new WorkflowError('Sandbox workflow unavailable.',503)}return x;
}
async function stripe(path,params,key){
 // Use the sandbox account's configured Stripe API version, as the working invoice endpoint does.
 const headers={Authorization:'Bearer '+process.env.STRIPE_SECRET_KEY};
 if(key)headers['Idempotency-Key']=key;
 if(params)headers['Content-Type']='application/x-www-form-urlencoded';
 const r=await fetch('https://api.stripe.com/v1'+path,{method:params?'POST':'GET',headers,body:params?new URLSearchParams(params).toString():undefined,cache:'no-store'});
 const x=await r.json().catch(()=>({}));
 if(!r.ok){
  const step=path==='/accounts'?'account creation':path==='/account_links'?'onboarding link creation':path==='/account'?'platform verification':'account verification';
  const clean=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(v)?v:'unknown';
  const code=clean(x.error?.code||x.error?.type),requestId=clean(r.headers.get('request-id'));
  // Only sanitized error codes and request identifiers; no account data or credentials.
  console.warn('Stripe sandbox onboarding failed',JSON.stringify({step,http:r.status,code,requestId}));
  throw new WorkflowError('Stripe sandbox '+step+' failed (HTTP '+r.status+', '+code+', request '+requestId+'). Your existing reservation is preserved.',503);
 }
 return x;
}
function accountMatches(a,user,session){return acct(a?.id)&&a.id!==PLATFORM&&a.country==='US'&&a.controller?.is_controller===true&&a.metadata?.shiftstack_worker_id===user&&a.metadata?.shiftstack_onboarding_nonce===session.nonce&&(!session.account||a.id===session.account)}
function cents(v){if(typeof v!=='string'||!/^(?:0|[1-9]\d{0,3})(?:\.\d{1,2})?$/.test(v))return null;const [d,f='']=v.split('.');return Number(d)*100+Number(f.padEnd(2,'0'))}
function callback(postId){const host=process.env.VERCEL_URL||'';if(!/^shiftshack-[a-z0-9-]+\.vercel\.app$/.test(host))throw new WorkflowError('Invalid preview callback configuration.',503);return 'https://'+host+'/contractor-onboarding.html?postId='+encodeURIComponent(postId)}
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('Allow','POST');
 if(req.method!=='POST')return res.status(405).json({error:'POST only'});
 if(!ready())return res.status(503).json({error:'Sandbox workflow disabled on this deployment.'});
 try{
 const user=await actor(req.headers.authorization);if(!user)return res.status(401).json({error:'Sign in with a confirmed ShiftStack test account.'});
 if(!String(req.headers['content-type']||'').startsWith('application/json'))return res.status(415).json({error:'JSON required'});
 if(Number(req.headers['content-length']||0)>8192)return res.status(413).json({error:'Request too large'});
 let input;try{input=typeof req.body==='string'?JSON.parse(req.body):req.body}catch{return res.status(400).json({error:'Invalid JSON'})}
 if(!input||JSON.stringify(input).length>8192||!uuid(input.postId)||!['status','start','check','propose','approve'].includes(input.action))return res.status(400).json({error:'Invalid workflow request'});
 const {postId,action}=input;const status=await workflow(user,postId,'status');
 if(action==='status')return res.status(200).json(status);
 if(action==='approve'){if(status.role!=='owner'||!status.quote||input.quoteId!==status.quote.id)return res.status(403).json({error:'Only the job owner may approve the displayed quote.'});return res.status(200).json(await workflow(user,postId,'approve',{quoteId:input.quoteId}))}
 if(status.role!=='worker')return res.status(403).json({error:'Only the assigned contractor may perform this action.'});
 if(action==='propose'){
 const labor=cents(input.labor),materials=cents(input.materials||'0'),description=typeof input.description==='string'?input.description.trim():'';
 if(labor===null||materials===null||labor<1000||labor+materials>999999||description.length<5||description.length>200)return res.status(400).json({error:'Provide a description and valid labor/material prices.'});
 return res.status(200).json(await workflow(user,postId,'propose',{labor,materials,description}));
 }
 const platform=await stripe('/account');if(platform.id!==PLATFORM)throw new WorkflowError('Wrong Stripe sandbox account.',503);
 const session=await workflow(user,postId,'begin');if(!uuid(session.nonce))throw new WorkflowError('Onboarding reservation unavailable.',503);
 let account;
 if(session.account){if(!acct(session.account))throw new WorkflowError('Account binding invalid.');account=await stripe('/accounts/'+encodeURIComponent(session.account))}
 else{
 if(action==='check')return res.status(200).json({ready:false,message:'Start contractor onboarding first.'});
 const created=Date.parse(session.createdAt);if(!Number.isFinite(created)||Date.now()-created>20*3600000||created>Date.now()+60000)throw new WorkflowError('Expired onboarding reservation. Operator review required; no new account created.');
 // Stable idempotency key within Stripe retention window. Never accept an account ID from a client.
 account=await stripe('/accounts',{country:'US','controller[fees][payer]':'application','controller[losses][payments]':'application','controller[stripe_dashboard][type]':'express','capabilities[transfers][requested]':'true','metadata[shiftstack_worker_id]':user,'metadata[shiftstack_onboarding_nonce]':session.nonce},'shiftstack-sandbox-onboard-'+session.nonce);
 if(!accountMatches(account,user,session))throw new WorkflowError('Stripe account could not be matched to the signed-in contractor.');
 await workflow(user,postId,'bind',{account:account.id,nonce:session.nonce});
 }
 if(!accountMatches(account,user,session))throw new WorkflowError('Stripe account does not belong to this onboarding reservation.');
 if(account.details_submitted===true&&account.payouts_enabled===true&&account.capabilities?.transfers==='active'&&(!account.requirements?.disabled_reason)){
 await workflow(user,postId,'verify',{account:account.id});return res.status(200).json({ready:true,message:'Stripe sandbox onboarding and transfer eligibility verified.'});
 }
 if(action==='check')return res.status(200).json({ready:false,message:'Stripe onboarding is incomplete. Resume onboarding, then check again.'});
 const back=callback(postId);const link=await stripe('/account_links',{account:account.id,type:'account_onboarding',refresh_url:back,return_url:back});
 let url;try{url=new URL(link.url)}catch{throw new WorkflowError('Invalid onboarding URL.',503)}
 if(url.protocol!=='https:'||url.hostname!=='connect.stripe.com'||url.username||url.password)throw new WorkflowError('Invalid onboarding URL.',503);
 return res.status(200).json({ready:false,onboardingUrl:url.href});
 }catch(err){return res.status(err instanceof WorkflowError?err.status:503).json({error:err instanceof WorkflowError?err.message:'Sandbox workflow could not be completed safely.'})}
}
