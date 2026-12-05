// Playwise: offscreen document that owns the audio graphs of captured tabs.
//
// One graph per tab:
//   MediaStreamSource → 10 × BiquadFilter (EQ) → mono downmix → night-mode
//   compressor → makeup gain → StereoPanner (balance) → Gain (volume)
//   → DynamicsCompressor (limiter) → destination
//
// The graph must always end at `destination`: a captured tab is silent
// unless we play its audio back.
(() => {
  'use strict';
  const { MSG, TARGET, storage } = globalThis.PW;

  const SILENCE_RMS = 0.0005;
  const SILENCE_CHECK_MS = 2000;
  const SILENT_AFTER_NAV_MS = 30000; // release a capture if the new page stays quiet this long
  const RAMP = 0.03; // seconds, avoids clicks on changes

  /** @type {Map<number, object>} */
  const graphs = new Map();
  let ctx = null;
  let silenceTimer = 0;

  function audioContext() {
    if (!ctx || ctx.state === 'closed') ctx = new AudioContext();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  function buildGraph(stream) {
    const ac = audioContext();
    const source = ac.createMediaStreamSource(stream);
    const filters = storage.EQ_BANDS.map((freq, i, all) => {
      const f = ac.createBiquadFilter();
      f.type = i === 0 ? 'lowshelf' : i === all.length - 1 ? 'highshelf' : 'peaking';
      f.frequency.value = freq;
      f.Q.value = 1.41;
      f.gain.value = 0;
      return f;
    });
    const mono = ac.createGain();
    const night = ac.createDynamicsCompressor();
    const makeup = ac.createGain();
    const panner = ac.createStereoPanner();
    const volume = ac.createGain();
    const limiter = ac.createDynamicsCompressor();
    const analyser = ac.createAnalyser();
    analyser.fftSize = 1024;

    limiter.threshold.value = -2;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;

    let node = source;
    for (const f of filters) {
      node.connect(f);
      node = f;
    }
    node.connect(mono);
    mono.connect(night);
    night.connect(makeup);
    makeup.connect(panner);
    panner.connect(volume);
    volume.connect(limiter);
    limiter.connect(ac.destination);
    limiter.connect(analyser);

    return { stream, source, filters, mono, night, makeup, panner, volume, limiter, analyser, buffer: new Float32Array(analyser.fftSize), silentMs: 0, armed: false };
  }

  function applyAudio(g, rawAudio) {
    const a = storage.sanitizeAudio(rawAudio);
    const now = audioContext().currentTime;
    a.eq.forEach((gain, i) => g.filters[i].gain.setTargetAtTime(gain, now, RAMP));

    // Mono: forcing one channel makes Web Audio downmix L+R ("speakers" rules).
    g.mono.channelCount = a.mono ? 1 : 2;
    g.mono.channelCountMode = a.mono ? 'explicit' : 'max';
    g.mono.channelInterpretation = 'speakers';

    // Night mode: heavy compression so quiet speech and loud effects end up
    // closer together. The compressor adds its own makeup gain; `makeup`
    // trims it a little so the limiter isn't working all the time.
    // Off = a transparent compressor (ratio 1).
    if (a.night) {
      g.night.threshold.setTargetAtTime(-40, now, RAMP);
      g.night.knee.setTargetAtTime(20, now, RAMP);
      g.night.ratio.setTargetAtTime(8, now, RAMP);
      g.night.attack.setTargetAtTime(0.003, now, RAMP);
      g.night.release.setTargetAtTime(0.25, now, RAMP);
      g.makeup.gain.setTargetAtTime(0.7, now, RAMP);
    } else {
      g.night.threshold.setTargetAtTime(0, now, RAMP);
      g.night.knee.setTargetAtTime(0, now, RAMP);
      g.night.ratio.setTargetAtTime(1, now, RAMP);
      g.makeup.gain.setTargetAtTime(1, now, RAMP);
    }

    g.panner.pan.setTargetAtTime(a.balance / 100, now, RAMP);
    g.volume.gain.setTargetAtTime(a.volume / 100, now, RAMP);
  }

  async function start(tabId, streamId, audio) {
    if (graphs.has(tabId)) stop(tabId);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
        video: false,
      });
    } catch (err) {
      return { ok: false, error: `Chrome refused the tab capture (${err?.name || 'error'}).` };
    }
    const g = buildGraph(stream);
    graphs.set(tabId, g);
    applyAudio(g, audio);
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (graphs.get(tabId) === g) {
          stop(tabId);
          notifyEnded(tabId, 'ended');
        }
      });
    }
    ensureSilenceTimer();
    return { ok: true };
  }

  function stop(tabId) {
    const g = graphs.get(tabId);
    if (!g) return;
    graphs.delete(tabId);
    for (const track of g.stream.getTracks()) track.stop();
    try {
      g.source.disconnect();
      g.limiter.disconnect();
    } catch {
      // Already disconnected.
    }
    if (!graphs.size) {
      clearInterval(silenceTimer);
      silenceTimer = 0;
    }
  }

  function notifyEnded(tabId, reason) {
    chrome.runtime.sendMessage({ type: MSG.CAPTURE_ENDED, tabId, reason }).catch(() => {});
  }

  /** After a navigation, a tab that stays silent is released. */
  function checkSilence() {
    for (const [tabId, g] of graphs) {
      g.analyser.getFloatTimeDomainData(g.buffer);
      let sum = 0;
      for (const v of g.buffer) sum += v * v;
      const rms = Math.sqrt(sum / g.buffer.length);
      if (rms > SILENCE_RMS) {
        g.silentMs = 0;
        g.armed = false; // the new page plays audio: keep the capture
        continue;
      }
      g.silentMs += SILENCE_CHECK_MS;
      if (g.armed && g.silentMs >= SILENT_AFTER_NAV_MS) {
        stop(tabId);
        notifyEnded(tabId, 'silent');
      }
    }
  }

  function ensureSilenceTimer() {
    if (!silenceTimer) silenceTimer = setInterval(checkSilence, SILENCE_CHECK_MS);
  }

  const handlers = {
    [MSG.OFFSCREEN_START]: (msg) => start(msg.tabId, msg.streamId, msg.audio),
    [MSG.OFFSCREEN_UPDATE](msg) {
      const g = graphs.get(msg.tabId);
      if (!g) return { ok: false, error: 'Not captured.' };
      applyAudio(g, msg.audio);
      return { ok: true };
    },
    [MSG.OFFSCREEN_STOP](msg) {
      stop(msg.tabId);
      return { ok: true };
    },
    [MSG.OFFSCREEN_LIST]: () => ({ tabIds: [...graphs.keys()] }),
    [MSG.OFFSCREEN_NAVIGATED](msg) {
      const g = graphs.get(msg.tabId);
      if (g) {
        g.armed = true;
        g.silentMs = 0;
      }
      return { ok: true };
    },
  };

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== TARGET.OFFSCREEN || !handlers[msg.type]) return false;
    Promise.resolve()
      .then(() => handlers[msg.type](msg))
      .then(sendResponse, (err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  });
})();
