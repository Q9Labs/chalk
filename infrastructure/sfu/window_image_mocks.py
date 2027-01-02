"""The doctl, ssh, docker, curl, git and nc stand-ins and the openssl stub `window-image` runs against in test_window_image.py."""

MOCK = r'''#!/usr/bin/env python3
import json, os, re, socket, sys, time
from pathlib import Path

tool, args, root = os.path.basename(sys.argv[0]), sys.argv[1:], os.environ['MOCK_ROOT']
stdin = '' if sys.stdin.isatty() else sys.stdin.read()
log = lambda name, text: open(f'{root}/{name}', 'a').write(text + '\n')
builder = os.environ['MOCK_BUILDER']

if tool == 'git':
    command = args[2:]
    if command[:2] == ['rev-parse', 'HEAD']:
        print(os.environ['MOCK_HEAD'])
    elif command[:1] == ['status']:
        print(os.environ.get('MOCK_DIRTY', ''), end='')
elif tool == 'docker':
    log('docker-calls', json.dumps(args))
    if args[:1] == ['save']:
        print('image')
elif tool == 'curl':
    if 'api.ipify.org' in ' '.join(args):
        print(os.environ['MOCK_OPERATOR'], end='')
    elif any(a.endswith('/readyz') for a in args):
        print(os.environ['MOCK_READY'], end='')
    else:
        sys.exit(1)
elif tool == 'doctl':
    log('doctl-calls', ' '.join(args))
    if args[:2] == ['compute', 'ssh-key']:
        print(json.dumps([{'id': 4242, 'name': 'chalk-sfu-operator'}]))
    elif args[:3] == ['compute', 'droplet', 'create']:
        if '--user-data-file' in args:
            Path(root, 'user-data.yaml').write_text(Path(args[args.index('--user-data-file') + 1]).read_text())
        networks = [] if os.environ.get('MOCK_NO_ADDRESS') else [{'type': 'public', 'ip_address': builder}]
        print(json.dumps([{'id': 777, 'networks': {'v4': networks}}]))
    elif args[:3] == ['compute', 'snapshot', 'get'] and os.environ.get('MOCK_VERIFY'):
        print(json.dumps([{'name': 'chalk-sfu-window-staging-mock', 'regions': os.environ.get('MOCK_REGIONS', 'sgp1').split(',')}]))
    elif args[:3] == ['compute', 'firewall', 'create']:
        print(json.dumps([{'id': 'test-firewall'}]))
    elif args[:3] == ['compute', 'droplet', 'get']:
        sys.exit(1)
    elif args[:3] == ['compute', 'droplet', 'delete'] and os.environ.get('MOCK_DELETE_FAIL'):
        sys.exit(1)
    elif args[:3] == ['compute', 'snapshot', 'list']:
        name = re.search(r'--snapshot-name (\S+)', Path(root, 'doctl-calls').read_text()).group(1)
        print(json.dumps([{'id': '99001', 'name': name}]))
elif tool == 'nc':
    sys.exit(args[-1] == '22')
elif tool == 'ssh':
    if '-N' in args:  # the tunnel: listen where the script expects it, until killed
        port = int(re.search(r'-L (\d+):', ' '.join(args)).group(1))
        server = socket.socket()
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(('127.0.0.1', port))
        server.listen()
        log('ssh-calls', ' '.join(args))
        time.sleep(60)
        sys.exit(0)
    command = ' '.join(args[next(i for i, a in enumerate(args) if a.startswith('root@')) + 1:])
    log('ssh-calls', ' '.join(args))
    log('ssh-commands', command)
    upload = re.match(r"(?:umask \d+ && )?cat > (\S+)", command)
    if upload:
        path = Path(root, 'node', upload.group(1).lstrip('/'))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(stdin)
    if os.environ.get('MOCK_SSH') == 'denied':
        print('root@host: Permission denied (publickey).')
        sys.exit(255)
    if '{{.Id}}' in command:
        print('sha256:feedface')
    elif 'Labels' in command:
        print(os.environ['MOCK_HEAD'])
'''

OPENSSL = '''#!/bin/sh
case "$*" in
  *-enddate*) echo "notAfter=Jan  1 00:00:00 2030 GMT" ;;
  *-pubkey*|*-pubout*) echo same ;;
esac
'''
