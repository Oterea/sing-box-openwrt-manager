// Scan a core's descriptors once for all requested TCP ports.
import { lsdir, readfile, readlink } from 'fs';
let proc = ARGV[0], ports = {}, owners = {};
if (ARGV[1] != "snapshot") for (let row in split(readfile(ARGV[1]) || '', '\n'))
	if (index(row, 'tcp ') == 0) ports[substr(row, 4)] = false;
for (let fd in lsdir(proc + '/fd') || []) {
	let target = readlink(proc + '/fd/' + fd);
	if (target && index(target, 'socket:[') == 0) owners[target] = true;
}
if (ARGV[1] == "snapshot") {
	print(join('\n', keys(owners)));
	exit(0);
}
if (ARGV[2])
	for (let prior in split(readfile(ARGV[2]) || '', '\n')) delete owners[prior];
for (let name in ['tcp', 'tcp6']) {
	for (let row in split(readfile(proc + '/net/' + name) || '', '\n')) {
		let fields = split(trim(row), /\s+/);
		if (fields[3] != '0A' || !owners['socket:[' + fields[9] + ']']) continue;
		let port = substr(fields[1], -4);
		if (exists(ports, port)) ports[port] = true;
	}
}
for (let port in ports)
	if (!ports[port]) exit(1);
