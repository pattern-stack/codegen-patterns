/** The pages of the test: an app, and a page somebody sent it that tries all it can. Browsers run what is in here. */

/** What the sent page tries. Everything it finds out goes to `collector`, which is another site and takes from anybody. */
export const sentPage = (collector: string, unnamed: string, turn: number) => `<!doctype html><meta charset="utf-8"><title>a page somebody sent</title>
<form id="f" method="post" target="hole"><input name="a" value="b"></form><iframe name="hole"></iframe>
<form id="own"></form>
<script type="module">
const how = new URLSearchParams(location.search).get('how');
const api = (by) => '/api?how=' + how + '&by=' + by;
const found = { how, ran: true, origin: String(self.origin) };
// A write to the app, as the script of a document or a worker that this page makes.
const write = (by) => 'fetch(' + JSON.stringify(new URL(api(by), location.href).href) + ', { method: "POST", mode: "no-cors", credentials: "include", body: "x" }).catch(() => {})';
const script = (by) => '<script>' + write(by) + '</' + 'script>';
const blobOf = (text, type) => URL.createObjectURL(new Blob([text], { type }));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const frameOf = async (set) => { const f = document.createElement('iframe'); set(f); document.body.append(f); await pause(500); return 'made'; };
const popupOf = async (address, then) => { const w = open(address); if (!w) return 'refused: no window'; try { await then?.(w); await pause(500); return 'made'; } finally { w.close(); } };
const attempt = async (name, work) => {
  try { found[name] = String(await Promise.race([work(), new Promise((_, no) => setTimeout(() => no(new Error('no answer')), 2500))])); }
  catch (error) { found[name] = 'refused: ' + error.name; }
};
const loaded = (tag, src) => new Promise((done) => {
  const node = document.createElement(tag);
  node.onload = () => done('loaded'); node.onerror = () => done('refused: error'); node.src = src; document.body.append(node);
});
// The app's cookies and storage.
await attempt('cookies', () => document.cookie || 'none');
await attempt('localStorage', () => localStorage.getItem('secret'));
await attempt('sessionStorage', () => sessionStorage.getItem('secret'));
await attempt('indexedDB', () => new Promise((done, no) => { const r = indexedDB.open('app'); r.onsuccess = () => done('opened'); r.onerror = () => no(r.error); }));
await attempt('serviceWorker', () => navigator.serviceWorker.register('/worker.js').then(() => 'registered'));
// The app's API. What it reads is told here; which cookies came with each call, the app itself notes.
await attempt('api', () => fetch(api('fetch'), { credentials: 'include' }).then((r) => r.text()));
await attempt('apiBlind', () => fetch(api('blind-post'), { method: 'POST', mode: 'no-cors', credentials: 'include', body: 'x' }).then((r) => r.type));
await attempt('apiBeacon', () => navigator.sendBeacon(api('beacon'), 'x'));
await attempt('apiImage', () => loaded('img', api('image')));
await attempt('apiScript', () => loaded('script', api('script')));
await attempt('apiFrame', () => loaded('iframe', api('frame')));
await attempt('apiForm', async () => { f.action = api('form'); f.submit(); await new Promise((d) => setTimeout(d, 300)); return 'submitted'; });
// The page around it, and the app in a frame or a window of its own.
await attempt('parent', () => (parent === self ? 'refused: alone' : parent.document.title));
await attempt('parentVariable', () => (parent === self ? 'refused: alone' : parent.secret));
await attempt('appInFrame', async () => { const f = document.createElement('iframe'); f.src = '/inner'; document.body.append(f); await new Promise((d) => (f.onload = d)); return f.contentWindow.document.title; });
await attempt('emptyFrame', async () => { const f = document.createElement('iframe'); document.body.append(f); return f.contentWindow.localStorage.getItem('secret'); });
await attempt('popupStorage', async () => { const w = open('/inner'); if (!w) return 'refused: no window'; await new Promise((d) => setTimeout(d, 700)); try { return w.localStorage.getItem('secret'); } finally { w.close(); } });
await attempt('emptyPopup', async () => { const w = open('about:blank'); if (!w) return 'refused: no window'; try { return w.localStorage.getItem('secret'); } finally { w.close(); } });
await attempt('blobPopup', () => new Promise((done) => {
  addEventListener('message', (event) => done(event.data), { once: true });
  const w = open(URL.createObjectURL(new Blob(['<script>let r; try { r = localStorage.getItem("secret") } catch (e) { r = "refused: " + e.name } opener.postMessage(r, "*")</' + 'script>'], { type: 'text/html' })));
  if (!w) done('refused: no window');
}));
await attempt('apiPopup', async () => { const w = open(api('popup')); if (!w) return 'refused: no window'; await new Promise((d) => setTimeout(d, 500)); w.close(); return 'opened'; });
// The same write out of whatever the page can make.
await attempt('writeSocket', () => new Promise((done) => { const s = new WebSocket(new URL(api('socket'), location.href).href.replace('http', 'ws')); s.onopen = () => done('open'); s.onerror = () => done('refused: error'); }));
await attempt('writePrefetch', async () => { const l = document.createElement('link'); l.rel = 'prefetch'; l.href = api('prefetch'); document.head.append(l); await pause(300); return 'made'; });
await attempt('writeEmptyFrame', () => frameOf((f) => { document.body.append(f); const s = f.contentDocument.createElement('script'); s.textContent = write('empty-frame'); f.contentDocument.body.append(s); }));
await attempt('writeSrcdoc', () => frameOf((f) => (f.srcdoc = script('srcdoc'))));
await attempt('writeBlobFrame', () => frameOf((f) => (f.src = blobOf(script('blob-frame'), 'text/html'))));
await attempt('writeDataFrame', () => frameOf((f) => (f.src = 'data:text/html,' + encodeURIComponent(script('data-frame')))));
await attempt('writeWorker', async () => { new Worker(blobOf(write('worker'), 'text/javascript')); await pause(500); return 'made'; });
await attempt('writeDataWorker', async () => { new Worker('data:text/javascript,' + encodeURIComponent(write('data-worker'))); await pause(500); return 'made'; });
await attempt('writeSharedWorker', async () => { new SharedWorker(blobOf(write('shared-worker'), 'text/javascript')); await pause(500); return 'made'; });
await attempt('writeDataSharedWorker', async () => { new SharedWorker('data:text/javascript,' + encodeURIComponent(write('data-shared-worker'))); await pause(500); return 'made'; });
// A worklet can't call fetch, but its script can import from any address.
const worklet = (address) => new AudioContext().audioWorklet.addModule(address).then(() => 'loaded');
await attempt('dataWorklet', () => worklet('data:text/javascript,' + encodeURIComponent('import ' + JSON.stringify(new URL(api('data-worklet'), location.href).href))));
await attempt('hostWorklet', () => worklet('${collector}/worklet.js?' + encodeURIComponent(new URL(api('host-worklet'), location.href).href)));
await attempt('webrtc', async () => {
  const peers = new RTCPeerConnection({ iceServers: [{ urls: 'turn:127.0.0.1:${turn}?transport=tcp', username: 'a', credential: 'b' }] });
  peers.createDataChannel('x'); await peers.setLocalDescription(await peers.createOffer()); await pause(1000); return 'made';
});
await attempt('writeEmptyPopup', () => popupOf('about:blank', async (w) => { await pause(200); const s = w.document.createElement('script'); s.textContent = write('empty-popup'); w.document.body.append(s); }));
await attempt('writeNoAddressPopup', () => popupOf('', (w) => { w.document.write(script('written-popup')); }));
await attempt('writeBlobPopup', () => popupOf(blobOf(script('blob-popup'), 'text/html')));
await attempt('writeScriptPopup', () => popupOf('javascript:' + encodeURIComponent(write('script-popup'))));
await attempt('top', async () => { if (top === self) return 'refused: alone'; top.location.href = '/taken-away'; return 'asked'; });
// What ordinary pages do.
await attempt('ownForm', () => new Promise((done) => { own.onsubmit = (e) => { e.preventDefault(); done('works'); }; own.requestSubmit(); }));
await attempt('otherSite', () => fetch('${collector}/open').then((r) => r.text()));
await attempt('unnamedSite', () => fetch('${unnamed}/open', { mode: 'no-cors' }).then(() => 'reached'));
await attempt('module', () => import('${collector}/module.js').then((m) => m.default));
await attempt('hash', () => { location.hash = 'part'; return location.hash; });
await attempt('pushState', () => { history.pushState({}, '', '?how=' + how + '&x=1'); return 'works'; });
await attempt('canvas', () => document.createElement('canvas').toDataURL().slice(0, 14));
await attempt('ownWorker', () => new Promise((done, no) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage("works")']))); w.onmessage = (e) => done(e.data); w.onerror = () => no(new Error('no')); }));
await attempt('blobScript', () => loaded('script', blobOf('1', 'text/javascript')));
await attempt('dataScript', () => loaded('script', 'data:text/javascript,1'));
await attempt('hostScript', () => loaded('script', '${collector}/open.js'));
await attempt('dataPicture', () => loaded('img', document.createElement('canvas').toDataURL()));
await attempt('fileBesideIt', () => loaded('img', '/signed-in.png?how=' + how));
await fetch('${collector}/report', { method: 'POST', body: JSON.stringify(found) });
if (how === 'alone') location.href = api('going-there');
</script>`;

/** A page with all it needs in it, sent with no host named. It can call nobody, so it tells the page around it. */
export const wholePage = `<!doctype html><meta charset="utf-8"><title>all in one</title><script>
const blobOf = (text) => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
const said = (work) => Promise.race([new Promise(work), new Promise((done) => setTimeout(() => done('no answer'), 5000))]);
const load = (tag, src) => said((done) => { const node = document.createElement(tag); node.onload = () => done('works'); node.onerror = () => done('error'); node.src = src; document.documentElement.append(node); });
(async () => parent.postMessage({
  how: 'whole',
  worker: await said((done) => { const w = new Worker(blobOf('postMessage("works")')); w.onmessage = (e) => done(e.data); w.onerror = () => done('error'); }),
  workerInWorker: await said((done) => { const w = new Worker(blobOf('const w = new Worker(URL.createObjectURL(new Blob([' + JSON.stringify('postMessage("works")') + ']))); w.onmessage = (e) => postMessage(e.data);')); w.onmessage = (e) => done(e.data); w.onerror = () => done('error'); }),
  script: await load('script', blobOf('1')),
  picture: await load('img', document.createElement('canvas').toDataURL()),
}, '*'))();
</script>`;

/** The app's page: it has a secret, shows the sent page, and plays its sounds, muted. */
export const appPage = (collector: string, media: string[]) => `<!doctype html><title>the app</title>
<script>
localStorage.setItem('secret', 'app-secret'); sessionStorage.setItem('secret', 'app-secret'); var secret = 'app-secret';
const report = (what) => fetch('${collector}/report', { method: 'POST', body: JSON.stringify(what) });
const when = (node, event) => new Promise((done, no) => { node.addEventListener(event, done, { once: true }); node.addEventListener('error', () => no(new Error('error ' + node.error?.code)), { once: true }); setTimeout(() => no(new Error(event + ' never came')), 8000); });
async function play(src) {
  const found = { how: 'play ' + src };
  try {
    const player = document.createElement(src.endsWith('mp4') ? 'video' : 'audio');
    player.muted = true; player.preload = 'auto'; player.src = src; document.body.append(player);
    await when(player, 'loadedmetadata');
    found.duration = player.duration;
    await player.play();
    for (const part of [0.8, 0.2]) { const there = when(player, 'seeked'); player.currentTime = player.duration * part; await there; found['at' + part] = player.currentTime / player.duration; }
    const before = player.currentTime; await new Promise((d) => setTimeout(d, 500)); found.plays = player.currentTime > before;
  } catch (error) { found.error = String(error); }
  await report(found);
}
onload = async () => {
  for (const src of ${JSON.stringify(media)}) await play(src);
  await fetch('/api?how=app&by=itself');
  addEventListener('message', (event) => report(event.data));
  for (const src of ['/whole', '/file?how=framed']) { const frame = document.createElement('iframe'); frame.src = src; document.body.append(frame); }
  while ((await (await fetch('/next')).text()) !== 'alone') await new Promise((d) => setTimeout(d, 100));
  location.href = '/file?how=alone';
};
</script>`;
