"""Two Chromium profiles with simulated API and Play services. No network traffic."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright
root=Path(__file__).resolve().parents[1]
origin='https://shiftstack.invalid/'
post='11111111-1111-4111-8111-111111111111'
state=dict(contractorVerified=True,approved=False)
errors=[]
def respond(route,role):
    req=route.request
    path=req.url.split('?')[0].removeprefix(origin)
    if path in ('contractor-onboarding.html','contractor-payments.html','index.html'):
        return route.fulfill(path=root/path,content_type='text/html')
    if path=='shiftstack-backend.js':
        return route.fulfill(content_type='text/javascript',body="""window.ShiftStackBackend={
        init:async()=>{},paymentMode:()=>window.previewMode||'direct',accessToken:async()=>'%s',currentUser:()=>({email:'owner@example.com'})}"""%role)
    if path=='api/stripe-sandbox-check':
        return route.fulfill(json={'status':'correct_stripe_sandbox_account'})
    if not path.startswith('api/'): return route.abort()
    assert req.headers.get('authorization')=='Bearer '+role
    body=req.post_data_json
    assert body['postId']==post
    if path=='api/contractor-workflow':
        if body['action']=='propose':
            assert role=='worker'
            state['quote']=dict(id='SS-test12345',description=body['description'],labor=int(body['labor'])*100,materials=int(body['materials'])*100)
        if body['action']=='approve':
            assert role=='owner' and body['quoteId']==state['quote']['id']
            state.update(approved=True,account='acct_SANDBOXTEST123')
        return route.fulfill(json=dict(state,role=role))
    assert role=='owner'
    if path=='api/contractor-invoice-status':
        return route.fulfill(json=state.get('invoice',{'status':'not_found'}),status=200 if 'invoice' in state else 404)
    assert path=='api/contractor-invoice' and state['approved'] and 'invoice' not in state
    assert body['laborUsd']=='100.00' and body['materialsUsd']=='50.00'
    state['invoice']=dict(sandbox=True,status='open',invoiceId='in_test',invoiceUrl='https://invoice.stripe.com/i/test')
    route.fulfill(json=state['invoice'])
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM'),headless=True)
    def page(role,width):
        p=browser.new_page(viewport=dict(width=width,height=800))
        p.set_default_timeout(3500)
        p.on('dialog',lambda dialog:dialog.accept())
        p.on('pageerror',lambda e:errors.append(str(e)))
        p.route('**/*',lambda route:respond(route,role))
        p.goto(origin+'contractor-onboarding.html?postId='+post)
        return p
    worker=page('worker',390)
    owner=page('owner',1024)
    worker.fill('#description','Yard cleanup')
    worker.fill('#labor','100')
    worker.fill('#materials','50')
    worker.click('#proposal button')
    worker.wait_for_selector('#quote')
    assert not worker.is_visible('#approve')
    owner.click('#reload')
    owner.wait_for_selector('#approve')
    assert '$10.00' in owner.inner_text('#quoteText')
    owner.click('#approve')
    owner.click('#invoice')
    owner.click('#submit')
    owner.wait_for_selector('#invoice-link')
    owner.reload()
    owner.wait_for_selector('#invoice-link')
    assert owner.is_disabled('#submit')
    state['invoice'].update(status='paid',paymentVerified=False)
    owner.reload()
    owner.get_by_text('Waiting for ShiftStack',exact=False).wait_for()
    assert owner.is_disabled('#submit') and not owner.is_visible('#invoice-link')
    state['invoice'].update(paymentVerified=True)
    owner.reload()
    owner.get_by_text('Test payment confirmed',exact=False).wait_for()
    assert not owner.is_visible('#invoice-link')
    for p in [worker,owner]:
        p.add_init_script("window.previewMode='off'")
        p.reload()
        p.get_by_text('off in this preview',exact=False).wait_for()
        assert not p.is_visible('#form') and not p.is_visible('#worker') and not p.is_visible('#invoice-link')
    assert not errors,errors
    print('PASS contractor quote, customer approval, labor fee, invoice creation and recovery across two simulated sessions')
    billing=browser.new_page()
    markup=(root/'index.html').read_text()
    script=markup[markup.index('const SHIFTSTACK_PREMIUM_PRODUCT_ID'):markup.index('async function showPremium()')]
    def play(route):
        if route.request.url.endswith('/api/play-premium-test'):
            return route.fulfill(json={'active':route.request.post_data_json['purchaseToken']=='test_token_ok'})
        route.fulfill(content_type='text/html',body='<button class="premium-btn"></button><script>'+script+'</script>')
    billing.route('**/*',play)
    billing.goto('https://shiftshack-simulated.vercel.app/')
    billing.evaluate("""() => {
      window.token='test_token_ok';
      window.getDigitalGoodsService=async()=>({listPurchases:async()=>[{itemId:'shiftstack_premium',purchaseToken:window.token}]});
    }""")
    assert billing.evaluate("refreshPremiumEntitlement()")
    billing.evaluate("window.token='expired_token'")
    assert not billing.evaluate("refreshPremiumEntitlement()")
    print('PASS simulated Premium restore and entitlement loss')
    browser.close()
