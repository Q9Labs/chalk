import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# What decides the Chalk SFU's media speed: the `media` paths in features.json, the latency kit, the stack it measures on and the SDK join and media code the kit drives.
LATENCY_EXTRA_PATHS = ('features/scorecard', 'perf/budgets.json', 'scripts/nightly-stack', 'scripts/prod-proof',
                       'sdks/typescript/client/src/connection', 'sdks/typescript/client/src/media',
                       '.github/workflows/nightly-latency.yml', '.github/workflows/nightly-proofs.yml')


def latency_paths():
    features = json.loads((ROOT / 'features.json').read_text())['features']
    # Guides the media feature owns, such as docs/network-resilience.md, cannot change a measurement.
    media = next(item for item in features if item['name'] == 'media')['paths']
    return tuple(path for path in media if not path.startswith('docs/')) + LATENCY_EXTRA_PATHS
