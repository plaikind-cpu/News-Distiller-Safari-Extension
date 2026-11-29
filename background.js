// News-Distiller background.js
// Runs the distill request OUTSIDE the popup so that dismissing the popup
// (tapping elsewhere on iOS) does not cancel the analysis. Progress and the
// final result are written to chrome.storage.local ("nd_job"); popup.js
// reads that on open and live-updates via storage.onChanged.
//
// NOTE: we deliberately do NOT use chrome.action.onClicked — it would suppress
// the default popup (and openPopup() is unsupported on iOS Safari).

const SERVER_URL = 'https://app.news-distiller.com';

function extractSummaryFromBuffer(buf) {
  var sumKey = '"summary": "';
  var sumStart = buf.indexOf(sumKey);
  if (sumStart === -1) return null;
  var textStart = sumStart + sumKey.length;
  var textEnd = textStart;
  while (textEnd < buf.length) {
    var ch = buf[textEnd];
    if (ch === '\\') { textEnd += 2; continue; }
    if (ch === '"') break;
    textEnd++;
  }
  var raw = buf.substring(textStart, textEnd)
    .replace(/\\n/g, '\n').replace(/\\t/g, '\t')
    .replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  return raw.length > 10 ? raw : null;
}

var _jobId = 0;

async function saveJob(job) {
  job.updated = Date.now();
  try { await chrome.storage.local.set({ nd_job: job }); } catch (e) {}
}

async function runJob(text, code, meta, tabUrl) {
  var myId = ++_jobId;
  var job = { id: myId, status: 'running', partial: '', result: null, error: null,
              meta: meta || null, tabUrl: tabUrl || '', started: Date.now(), chunks: 0, hb: Date.now() };
  await saveJob(job);

  // Heartbeat: periodic extension-API activity to discourage the browser from suspending this
  // script while the request is in flight (effect on iOS Safari is untested).
  var hbTimer = setInterval(function () {
    job.hb = Date.now();
    try { chrome.runtime.getPlatformInfo(function () {}); } catch (e) {}
    saveJob(job);
  }, 5000);

  try {
    var resp = await fetch(SERVER_URL + '/api/distill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.substring(0, 15000), code: code, style: 'executive', platform: 'ios' })
    });

    if (!resp.ok) {
      var ed = await resp.json().catch(function () { return {}; });
      var m = ed.error === 'free_exhausted'
        ? 'Free distillations used up. Get a Distiller Pack at pklmedialab.com'
        : (ed.error || ed.message || 'Analysis failed — please try again.');
      job.status = 'error'; job.error = m; await saveJob(job); return;
    }

    var reader = resp.body.getReader();
    var decoder = new TextDecoder();
    var buf = '', chunkBuffer = '', lastSave = 0;

    while (true) {
      var chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      var lines = buf.split('\n');
      buf = lines.pop();
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line.startsWith('data: ')) continue;
        var payload = line.slice(6).trim();
        if (!payload) continue;
        var msg;
        try { msg = JSON.parse(payload); } catch (e) { continue; }

        if (msg.error) { job.status = 'error'; job.error = msg.error; await saveJob(job); return; }

        if (msg.chunk) {
          job.chunks++;
          chunkBuffer += msg.chunk;
          var partial = extractSummaryFromBuffer(chunkBuffer);
          if (partial && Date.now() - lastSave > 150) {
            job.partial = partial; lastSave = Date.now();
            await saveJob(job);
          }
        }
        if (msg.done && msg.result) {
          job.status = 'done'; job.result = msg.result; job.partial = msg.result.summary || job.partial;
          await saveJob(job); return;
        }
      }
    }
    if (job.status === 'running') {
      job.status = 'error'; job.error = 'The analysis ended unexpectedly — please try again.';
      await saveJob(job);
    }
  } catch (e) {
    job.status = 'error';
    job.error = 'Network error (' + (e && e.message ? e.message : 'unknown') + ') — please try again.';
    await saveJob(job);
  } finally {
    clearInterval(hbTimer);
  }
}

chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
  if (request && request.action === 'startDistill') {
    try { chrome.storage.local.set({ nd_debug: { recv: Date.now(), textLen: (request.text || '').length, hasCode: !!request.code } }); } catch (e) {}
    // Keep the message channel open until the job finishes; this also helps
    // keep the background alive while the request is in flight.
    runJob(request.text || '', request.code || '', request.meta, request.tabUrl)
      .then(function () { try { sendResponse({ ok: true }); } catch (e) {} });
    return true;
  }
  return false;
});

chrome.runtime.onInstalled.addListener(function () {});
