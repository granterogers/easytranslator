#!/usr/bin/env python3
"""Accuracy scores for the real-engine e2e runs.

  python3 scripts/score_accuracy.py test-results/metrics

For every flows-<profile>-<lang>.json (written by tests/e2e/offline-flows.spec.mjs):
  - round-trip chrF: English -> xx -> English on-device, against the original
    English (sacrebleu). BLOCKING once tests/thresholds.json exists.
  - chrF vs Google: the on-device en->xx output against Google's translation of
    the same phrase. NON-BLOCKING: any error, CAPTCHA page or 429 skips it.
Writes accuracy-<profile>-<lang>.json next to the inputs.
"""
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import sacrebleu


def google(text, tgt):
    url = 'https://translate.googleapis.com/translate_a/single?' + urllib.parse.urlencode(
        {'client': 'gtx', 'sl': 'en', 'tl': tgt, 'dt': 't', 'q': text})
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (test lab)'})
    with urllib.request.urlopen(req, timeout=10) as res:
        body = res.read().decode('utf-8')
    data = json.loads(body)  # an HTML CAPTCHA page raises here -> skipped
    return ''.join(seg[0] for seg in data[0] if seg and seg[0])


def main(directory):
    out_dir = Path(directory)
    for f in sorted(out_dir.rglob('flows-*.json')):
        m = json.loads(f.read_text())
        if m.get('engine') != 'real':
            continue
        outputs = m.get('outputs') or []
        rt = [o for o in outputs if o.get('xxToEn')]
        result = {'profile': m['profile'], 'lang': m['lang'], 'phrases': len(rt)}
        if rt:
            result['roundTripChrF'] = round(sacrebleu.corpus_chrf([o['xxToEn'] for o in rt], [[o['src'] for o in rt]]).score, 2)
        hyps, refs, skipped = [], [], None
        for o in outputs:
            try:
                refs.append(google(o['src'], m['lang']))
                hyps.append(o['enToXx'])
                time.sleep(0.3)
            except Exception as err:  # noqa: BLE001 — non-blocking by design
                skipped = f'{type(err).__name__}: {err}'[:200]
                break
        if hyps and not skipped:
            result['googleChrF'] = round(sacrebleu.corpus_chrf(hyps, [refs]).score, 2)
        else:
            result['googleSkipped'] = skipped or 'no outputs'
        target = f.with_name(f"accuracy-{m['profile']}-{m['lang']}.json")
        target.write_text(json.dumps(result, indent=1))
        print(json.dumps(result))


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'test-results/metrics')
