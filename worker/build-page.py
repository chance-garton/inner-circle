"""Builds the static page for GitHub Pages from src/app.html.
Usage: python3 build-page.py <out.html> [api_url] [auth_url]"""
import re
import sys
src = open(__file__.rsplit('/', 1)[0] + '/src/app.html').read()
api = sys.argv[2] if len(sys.argv) > 2 else 'https://innerverse-circle.chance-5da.workers.dev'
auth = sys.argv[3] if len(sys.argv) > 3 else 'https://innerverse-plus.chance-5da.workers.dev'
dev = sys.argv[4] if len(sys.argv) > 4 else '0'
out = src.replace('__AUTH_URL__', auth, 1).replace("'__DEV__'", "'" + dev + "'", 1).replace("'__API__'", "'" + api + "'", 1)
assert '__API__' not in out and '__AUTH_URL__' not in out
# The page and the Worker hold the same link rules and symbol names; stop here if one was changed alone.
worker = open(__file__.rsplit('/', 1)[0] + '/src/worker.js').read()
links = lambda s: s.split('// >>> links', 1)[1].split('// <<< links', 1)[0]
assert links(src) == links(worker), 'the link rules in app.html and worker.js differ'
page_symbols = re.findall(r"^    (\w+): \[", src.split('const SYMBOL_SET = [', 1)[1].split('\n];', 1)[0], re.M)
worker_symbols = re.findall(r"'(\w+)'", worker.split('const SYMBOLS = [', 1)[1].split('];', 1)[0])
assert page_symbols == worker_symbols, 'the symbols in app.html and worker.js differ'
open(sys.argv[1], 'w').write(out)
print('wrote', sys.argv[1], len(out))
