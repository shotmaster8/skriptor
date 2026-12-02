import os, json, hashlib, sys
root = sys.argv[1]
files = []
h = hashlib.sha256()
for dp, dn, fn in os.walk(root):
    dn.sort()
    for f in sorted(fn):
        p = os.path.relpath(os.path.join(dp, f), root)
        if p in ('sw.js', 'sw.template.js', 'README.md', 'LICENSE') or p.startswith(('.git', 'tools', '.github')) or p.endswith('.map'): continue
        files.append('./' + p.replace(os.sep, '/'))
        h.update(open(os.path.join(dp, f), 'rb').read())
files.append('./')
tpl = open(os.path.join(root, 'sw.template.js')).read()
open(os.path.join(root, 'sw.js'), 'w').write(tpl.replace('__VERSION__', h.hexdigest()[:12]).replace('__FILES__', json.dumps(files, indent=0)))
print(len(files), 'files, version', h.hexdigest()[:12])
