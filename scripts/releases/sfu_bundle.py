"""What the SFU deploy bundle holds for a release: the node list and the certificates the node deploy installs."""
import subprocess

# The whole node list of a fleet whose standing nodes the window controller keeps and replaces blue/green.
NO_STATIC_NODES = 'none'


class NodeError(Exception):
    """A node could not be read or brought to the release; the message names the node."""


def read_nodes(path):
    """The node addresses in upgrade order, each with the node's ID when its line names one after the address."""
    if not path.is_file():
        raise NodeError(f'no node list at {path}; it holds one SFU node address per line')
    nodes = [(fields[0], ''.join(fields[1:2])) for fields in (line.split('#')[0].split() for line in path.read_text().splitlines()) if fields]
    if nodes == [(NO_STATIC_NODES, '')]:
        return []
    if not nodes or any(address == NO_STATIC_NODES for address, _ in nodes):
        raise NodeError(f'{path} lists no node; a fleet without static nodes lists the single line {NO_STATIC_NODES}')
    return nodes


def public_key(openssl, kind, path):
    arguments = ['x509', '-pubkey', '-noout', '-in', str(path)] if kind == 'certificate' else ['pkey', '-pubout', '-in', str(path)]
    result = subprocess.run([openssl, *arguments], capture_output=True, text=True)
    return result.stdout if result.returncode == 0 else None


def check_certificates(directory, openssl='openssl'):
    """Fails while the node deploy would still work, so an expiring certificate is a Promote refusal and not an outage.
    A certificate that does not match its key fails too: the deploy installs the pair and the node would not start.
    With capture.conf every node's worker identity counts too, a day before the deploy itself would refuse it."""
    expiring = [('operator.crt', 3), ('server.crt', 14)]
    if (directory / 'capture.conf').is_file():
        nodes = directory / 'nodes'
        for fields in (line.split('#')[0].split() for line in (nodes.read_text().splitlines() if nodes.is_file() else [])):
            if fields == [NO_STATIC_NODES]:
                continue
            if len(fields) == 1:
                raise NodeError('capture.conf needs every line of nodes to name its node ID after its address; fix nodes and run infrastructure/sfu/ci-secret publish production')
            if fields:
                expiring.append((f'capture-worker-{fields[1]}.crt', 15))
    for name, days in expiring:
        certificate = directory / name
        if not certificate.is_file():
            raise NodeError(f'missing {certificate}; run infrastructure/sfu/ci-secret publish production')
        if subprocess.run([openssl, 'x509', '-checkend', str(days * 86400), '-noout', '-in', str(certificate)], capture_output=True).returncode != 0:
            raise NodeError(f'{name} expires within {days} days or is unreadable; run infrastructure/sfu/ci-secret publish production')
        key = directory / name.replace('.crt', '.key')
        certified = public_key(openssl, 'certificate', certificate)
        if not key.is_file() or certified is None or certified != public_key(openssl, 'key', key):
            raise NodeError(f'{name} does not match {key.name}; run infrastructure/sfu/ci-secret publish production')
