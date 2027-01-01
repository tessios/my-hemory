use std::io::Write;
use std::time::Instant;

fn read_wav_16k_mono(path: &str) -> Result<Vec<f32>, String> {
    let b = std::fs::read(path).map_err(|e| format!("read {path}: {e}"))?;
    if &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return Err("not a RIFF/WAVE file".into());
    }
    let mut i = 12usize;
    let mut fmt_ok = false;
    let mut sample_rate = 0u32;
    let mut channels = 0u16;
    let mut bits = 0u16;
    let mut data: Option<(usize, usize)> = None;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let sz = u32::from_le_bytes(b[i + 4..i + 8].try_into().unwrap()) as usize;
        let body = i + 8;
        if id == b"fmt " {
            let f = u16::from_le_bytes([b[body], b[body + 1]]);
            channels = u16::from_le_bytes([b[body + 2], b[body + 3]]);
            sample_rate = u32::from_le_bytes(b[body + 4..body + 8].try_into().unwrap());
            bits = u16::from_le_bytes([b[body + 14], b[body + 15]]);
            fmt_ok = f == 1 || f == 0xFFFE;
        } else if id == b"data" {
            data = Some((body, sz.min(b.len().saturating_sub(body))));
            break;
        }
        i = body + sz + (sz & 1);
    }
    if !fmt_ok {
        return Err("unsupported wav format (need PCM)".into());
    }
    if sample_rate != 16000 || channels != 1 || bits != 16 {
        return Err(format!(
            "need 16kHz mono 16-bit PCM, got {sample_rate}Hz {channels}ch {bits}bit"
        ));
    }
    let (off, sz) = data.ok_or("no data chunk")?;
    let n = sz / 2;
    let mut out = Vec::with_capacity(n);
    for k in 0..n {
        let s = i16::from_le_bytes([b[off + 2 * k], b[off + 2 * k + 1]]);
        out.push(s as f32 / 32768.0);
    }
    Ok(out)
}

fn peak_rss_mb() -> f64 {
    if let Ok(s) = std::fs::read_to_string("/proc/self/status") {
        for line in s.lines() {
            if let Some(rest) = line.strip_prefix("VmHWM:") {
                let kb: f64 = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0.0);
                return kb / 1024.0;
            }
        }
    }
    0.0
}

fn cur_rss_mb() -> f64 {
    if let Ok(s) = std::fs::read_to_string("/proc/self/status") {
        for line in s.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                let kb: f64 = rest
                    .split_whitespace()
                    .next()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0.0);
                return kb / 1024.0;
            }
        }
    }
    0.0
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut asr = String::new();
    let mut vad = String::new();
    let mut para: Option<String> = None;
    let mut audio = String::new();
    let mut lang = "ko".to_string();
    let mut beam: usize = 4;
    let mut threads: usize = 1;
    let mut json_out: Option<String> = None;
    let mut hot: Vec<String> = Vec::new();
    let mut hot_score: f32 = 0.0;
    let mut a = 1;
    while a < args.len() {
        let k = args[a].as_str();
        let v = args.get(a + 1).cloned().unwrap_or_default();
        match k {
            "--asr" => asr = v,
            "--vad" => vad = v,
            "--para" => para = Some(v),
            "--audio" => audio = v,
            "--lang" => lang = v,
            "--beam" => beam = v.parse().unwrap_or(4),
            "--threads" => threads = v.parse().unwrap_or(1),
            "--json" => json_out = Some(v),
            "--hot" => hot.push(v),
            "--hot-score" => hot_score = v.parse().unwrap_or(0.0),
            _ => {}
        }
        a += 2;
    }
    if asr.is_empty() || vad.is_empty() || audio.is_empty() {
        eprintln!("usage: tinyasr_cli --asr ko.tzf --vad silero_vad.onnx [--para tinypar.tpar] --audio 16k.wav --lang ko --beam 4 --threads 1 [--hot TERM ...] [--json out.json]");
        std::process::exit(2);
    }
    let t0 = Instant::now();
    let pcm = read_wav_16k_mono(&audio).expect("wav");
    let dur = pcm.len() as f64 / 16000.0;
    let mut models = tinyasr::Models::load_file(&asr, &vad).expect("load models");
    if let Some(p) = &para {
        models.set_para_file(Some(std::path::Path::new(p))).expect("load para");
    }
    models.set_threads(threads);
    let t_load = t0.elapsed().as_secs_f64();
    let rss_after_load = cur_rss_mb();
    let langs = models.langs();
    let chunk_ms = models.chunk_ms();
    eprintln!(
        "[load] {:.3}s] langs={:?} chunk_ms={} rss={:.1}MB",
        t_load, langs, chunk_ms, rss_after_load
    );

    let t1 = Instant::now();
    let mut tr = tinyasr::Transcription::new(&models, &lang, beam).expect("new transcription");
    if !hot.is_empty() {
        let refs: Vec<&str> = hot.iter().map(|s| s.as_str()).collect();
        tr.set_context_phrases(&refs, hot_score);
    }
    let chunk = 16000usize; // 1 s pushes
    let mut pos = 0usize;
    while pos < pcm.len() {
        let end = (pos + chunk).min(pcm.len());
        tr.push(&pcm[pos..end]);
        pos = end;
        while let Some(words) = tr.next() {
            emit(&words, json_collect::push);
        }
    }
    tr.finish();
    while let Some(words) = tr.next() {
        emit(&words, json_collect::push);
    }
    let t_dec = t1.elapsed().as_secs_f64();
    let total = t0.elapsed().as_secs_f64();
    let peak = peak_rss_mb();
    let text = json_collect::take_text();
    println!("{}", text);
    if let Some(jp) = json_out {
        let mut f = std::fs::File::create(&jp).unwrap();
        writeln!(f, "{}", json_collect::take_json()).unwrap();
    }
    eprintln!(
        "[stats] audio={:.2}s load={:.3}s decode={:.3}s total={:.3}s RTF={:.4} speedup={:.1}x threads={} beam={} peakRSS={:.1}MB rssAfterLoad={:.1}MB",
        dur, t_load, t_dec, total, t_dec / dur, dur / t_dec, threads, beam, peak, rss_after_load
    );
}

fn emit(words: &[tinyasr::Word], _f: fn(tinyasr::Word)) {
    for w in words {
        json_collect::push(w.clone());
    }
}

mod json_collect {
    use std::cell::RefCell;
    use tinyasr::Word;
    thread_local! {
        static WORDS: RefCell<Vec<Word>> = RefCell::new(Vec::new());
    }
    pub fn push(w: Word) {
        WORDS.with(|c| c.borrow_mut().push(w));
    }
    pub fn take_text() -> String {
        WORDS.with(|c| {
            let ws = c.borrow();
            let mut s = String::new();
            for (i, w) in ws.iter().enumerate() {
                let t = w.text.replace('\u{2581}', " ");
                if t.trim() == "\n" || t.trim() == "\n\n" {
                    // paragraph / line break token
                    let before = s.trim_end().len();
                    s.truncate(before);
                    if s.ends_with('\n') || !s.is_empty() {
                        s.push('\n');
                    }
                    continue;
                }
                let need_space = i > 0 && !w.join && !s.ends_with('\n') && !s.is_empty();
                if need_space {
                    s.push(' ');
                }
                s.push_str(&t);
            }
            s
        })
    }
    pub fn take_json() -> String {
        WORDS.with(|c| {
            let ws = c.borrow();
            let mut s = String::from("[");
            for (i, w) in ws.iter().enumerate() {
                if i > 0 {
                    s.push(',');
                }
                s.push_str(&format!(
                    "{{\"text\":\"{}\",\"start\":{:.2},\"end\":{:.2},\"join\":{}}}",
                    w.text
                        .replace('\\', "\\\\")
                        .replace('"', "\\\"")
                        .replace('\n', "\\n"),
                    w.start,
                    w.end,
                    w.join
                ));
            }
            s.push(']');
            s
        })
    }
}
