/* Ostinato panel player for song pages.
   Plays the Copy ABC output of /ostinato-builder/ with looping, count off, tempo,
   and per-part volume/mute. Playback core ported from layouts/_default/ostinato-builder.html
   (togglePlay, startLoopScheduler, doCountIn).
   ponytail: duplicated from the builder rather than shared; extract a common file if a third
   consumer appears. */
(function () {
  'use strict';

  var audioCtx = null;
  var LOOP_LOOKAHEAD = 0.2;   // seconds

  // ── ABC parsing ──────────────────────────────────────────
  // Builder output: header, `V:id attrs` definitions, K:, then `V:id` bodies.
  function parseScore(abc) {
    var lines = abc.replace(/\r/g, '').split('\n');
    var header = [], defs = {}, order = [], keyLine = 'K:C', bodies = {}, cur = null, inBody = false;
    lines.forEach(function (ln) {
      var t = ln.trim();
      if (!inBody) {
        if (/^K:/.test(t)) { keyLine = t; inBody = true; return; }
        var d = t.match(/^V:\s*(\S+)\s+\S/);
        if (d) { defs[d[1]] = t; order.push(d[1]); return; }
        if (/^%%score/.test(t)) return;
        header.push(ln);
        return;
      }
      var v = t.match(/^V:\s*(\S+)\s*$/);
      if (v) { cur = v[1]; bodies[cur] = []; if (order.indexOf(cur) < 0) order.push(cur); return; }
      if (cur) bodies[cur].push(ln);
    });
    var parts = order.filter(function (id) { return bodies[id] && bodies[id].length; }).map(function (id) {
      var def = defs[id] || ('V:' + id);
      var nm = def.match(/\bname="([^"]*)"/);
      return {
        id: id,
        name: nm ? nm[1] : id,
        abc: function (hdr) {
          return hdr + '%%score [' + id + ']\n' + def + '\n' + keyLine + '\nV:' + id + '\n' + bodies[id].join('\n') + '\n';
        },
        bars: countBars(bodies[id]),
        volume: 1, muted: false, gain: null,
      };
    });
    var meter = (abc.match(/^M:\s*(\d+)\/(\d+)/m) || [0, 4, 4]);
    var q = abc.match(/^Q:\s*(?:[^=\n]*=)?\s*(\d+)/m);
    return {
      header: header.join('\n') + '\n',
      parts: parts,
      num: +meter[1], den: +meter[2],
      tempo: q ? +q[1] : 100,
    };
  }

  // Bars in one voice body: music lines only, split on barlines (`|]` and `||` count once).
  function countBars(bodyLines) {
    var music = bodyLines.filter(function (l) { return !/^\s*(w:|%)/.test(l); }).join(' ');
    return music.replace(/\|\]|\|\|/g, '|').split('|')
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s && s !== ':'; }).length;
  }

  // Always quarter = tempo: abcjs reads a bare `Q:n` as eighth = n in 6/8, which would
  // make each pass twice as long as the loop period computed below.
  function withTempo(abc, tempo) {
    if (/^Q:.*$/m.test(abc)) return abc.replace(/^Q:.*$/m, 'Q:1/4=' + tempo);
    return abc.replace(/^(L:.*\n)/m, '$1Q:1/4=' + tempo + '\n');
  }

  // ── One panel ────────────────────────────────────────────
  function initPanel(panel) {
    var src = panel.querySelector('script.op-abc');
    if (!src || !window.ABCJS) return;
    var abc = src.textContent.trim();
    var score = parseScore(abc);
    if (!score.parts.length) return;

    var playBtn  = panel.querySelector('.op-play');
    var stopBtn  = panel.querySelector('.op-stop');
    var loopBox  = panel.querySelector('.op-loop');
    var countBox = panel.querySelector('.op-countoff');
    var range    = panel.querySelector('.op-tempo-range');
    var tempoNum = panel.querySelector('.op-tempo-num');
    var mixer    = panel.querySelector('.op-mixer');
    var scoreEl  = panel.querySelector('.op-score');
    var hint     = panel.querySelector('.op-hint');

    var tempo = score.tempo;
    range.value = tempo; tempoNum.textContent = tempo;

    var isPlaying = false, sources = new Set(), loopTimer = null, loopAnchor = 0, loopPeriod = 0;
    var beatsPerBar = score.num * (4 / score.den);   // quarter units
    var bars = Math.max.apply(null, score.parts.map(function (p) { return p.bars; }));

    panel.querySelector('.op-count').textContent =
      score.parts.length === 1 ? '1 part' : score.parts.length + ' parts';

    // Render on first open: a collapsed <details> has no width to size the staff from.
    var rendered = false;
    function renderScore() {
      if (rendered) return;
      rendered = true;
      ABCJS.renderAbc(scoreEl.id, abc, {
        // Staff fits the panel width at full scale; responsive 'resize' shrinks it unreadably on phones.
        add_classes: true, staffwidth: Math.min(740, (scoreEl.clientWidth || 740) - 32),
        paddingleft: 16, paddingright: 16, paddingtop: 18, paddingbottom: 14,
      });
    }
    if (panel.open) renderScore();
    panel.addEventListener('toggle', function () {
      if (panel.open) renderScore();
      else if (isPlaying) stop();
    });

    // Mixer: one volume slider + mute per part.
    function level(p) { var v = p.muted ? 0 : p.volume; return v * v; }   // squared: feels even
    function applyLevel(p) { if (p.gain) p.gain.gain.setTargetAtTime(level(p), audioCtx.currentTime, 0.015); }
    score.parts.forEach(function (p) {
      var wrap = document.createElement('span'); wrap.className = 'op-part';
      var name = document.createElement('span'); name.className = 'op-part-name'; name.textContent = p.name;
      var vol = document.createElement('input');
      vol.type = 'range'; vol.min = 0; vol.max = 100; vol.step = 1; vol.value = 100;
      vol.className = 'op-vol'; vol.setAttribute('aria-label', 'Volume, ' + p.name);
      var val = document.createElement('span'); val.className = 'op-vol-val'; val.textContent = '100%';
      var mute = document.createElement('button');
      mute.type = 'button'; mute.className = 'op-btn op-btn-sm'; mute.textContent = 'Mute';
      mute.setAttribute('aria-pressed', 'false'); mute.setAttribute('aria-label', 'Mute ' + p.name);
      vol.addEventListener('input', function () { p.volume = this.value / 100; val.textContent = this.value + '%'; applyLevel(p); });
      mute.addEventListener('click', function () {
        p.muted = !p.muted;
        mute.classList.toggle('is-active', p.muted);
        mute.setAttribute('aria-pressed', p.muted ? 'true' : 'false');
        applyLevel(p);
      });
      wrap.appendChild(name); wrap.appendChild(vol); wrap.appendChild(val); wrap.appendChild(mute);
      mixer.appendChild(wrap);
    });

    range.addEventListener('input', function () {
      tempo = +this.value; tempoNum.textContent = tempo;
      if (isPlaying) stop();   // buffers are primed at one tempo; next Play re-primes
    });

    function clearLoop() { if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; } }

    function stop() {
      clearLoop();
      sources.forEach(function (s) { try { s.stop(); } catch (e) {} });
      sources.clear();
      isPlaying = false;
      playBtn.textContent = '\u25B6 Play'; playBtn.disabled = false; stopBtn.disabled = true;
    }

    var buffers = [];
    function startAll(when) {
      var last = null;
      buffers.forEach(function (b) {
        var s = audioCtx.createBufferSource();
        s.buffer = b.buffer; s.connect(b.part.gain); s.start(when);
        sources.add(s); last = s;
        s.onended = function () {
          sources.delete(s);
          if (s === last && isPlaying && !loopBox.checked) stop();
        };
      });
    }

    // Repeat on the audio clock one pass after the downbeat, so a late timer cannot stutter.
    function scheduleLoop() {
      clearLoop();
      var k = 1;
      (function next() {
        if (!isPlaying || !loopBox.checked) return;
        while (loopAnchor + k * loopPeriod <= audioCtx.currentTime + 0.005) k++;
        var delay = Math.max(0, (loopAnchor + k * loopPeriod - LOOP_LOOKAHEAD - audioCtx.currentTime) * 1000);
        loopTimer = setTimeout(function () {
          if (!isPlaying || !loopBox.checked) return;
          startAll(loopAnchor + k * loopPeriod);
          k++; next();
        }, delay);
      })();
    }
    loopBox.addEventListener('change', function () { if (isPlaying && loopBox.checked) scheduleLoop(); });

    function countIn() {
      var unit = (score.den === 8 && score.num % 3 === 0 && score.num >= 6) ? 1.5 : 4 / score.den;
      var beats = Math.max(1, Math.round(beatsPerBar / unit));
      var interval = unit * 60 / tempo, t0 = audioCtx.currentTime + 0.05;
      for (var i = 0; i < beats; i++) {
        var osc = audioCtx.createOscillator(), g = audioCtx.createGain(), t = t0 + i * interval;
        osc.connect(g); g.connect(audioCtx.destination);
        osc.type = 'triangle'; osc.frequency.value = i === 0 ? 880 : 660;
        g.gain.setValueAtTime(i === 0 ? 0.5 : 0.4, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.08);
        osc.start(t); osc.stop(t + 0.1);
      }
      return new Promise(function (r) { setTimeout(r, (beats * interval + 0.1) * 1000); });
    }

    async function play() {
      if (isPlaying) return;
      try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtx.state === 'suspended') await audioCtx.resume();
        playBtn.textContent = '\u25B6 Loading\u2026'; playBtn.disabled = true; hint.textContent = '';
        var hdr = withTempo(score.header, tempo);
        buffers = await Promise.all(score.parts.map(async function (p) {
          var s = new ABCJS.synth.CreateSynth();
          // Self-hosted soundfonts, same as the song player (abc-player-coordinator.js). The abcjs
          // default is a remote host that Safari does not load from.
          await s.init({ audioContext: audioCtx, visualObj: ABCJS.renderAbc('*', p.abc(hdr))[0],
            options: { soundFontUrl: '/soundfonts/' } });
          await s.prime();
          p.gain = audioCtx.createGain();
          p.gain.gain.value = level(p);
          p.gain.connect(audioCtx.destination);
          return { buffer: s.getAudioBuffer(), part: p };
        }));
        isPlaying = true; stopBtn.disabled = false;
        if (countBox.checked) {
          playBtn.textContent = '\u25B6 Count off\u2026';
          await countIn();
          if (!isPlaying) return;
        }
        loopAnchor = audioCtx.currentTime + 0.05;
        loopPeriod = beatsPerBar * bars * 60 / tempo;
        startAll(loopAnchor);
        if (loopBox.checked) scheduleLoop();
        playBtn.textContent = loopBox.checked ? '\u25B6 Looping\u2026' : '\u25B6 Playing\u2026';
      } catch (err) {
        console.error('Ostinato playback error:', err);
        stop();
        hint.textContent = 'Audio could not be loaded. Check your connection and try again.';
      }
    }

    playBtn.addEventListener('click', play);
    stopBtn.addEventListener('click', stop);
  }

  function init() { document.querySelectorAll('.ostinato-panel').forEach(initPanel); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
