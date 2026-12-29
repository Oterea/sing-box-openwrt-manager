// Only parse the final response after redirects. Never persist raw headers.
import { readfile } from 'fs';
let fields = {};
for (let line in split(readfile(ARGV[0]) || '', '\n')) {
	line = lc(trim(line));
	if (index(line, 'http/') == 0) fields = {};
	if (index(line, 'subscription-userinfo:') != 0) continue;
	for (let part in split(substr(line, index(line, ':') + 1), ';')) {
		let m = match(trim(part), /^(upload|download|total|expire)\s*=\s*([0-9]{1,16})$/);
		if (m) fields[m[1]] = int(m[2], 10);
	}
}
if (!length(keys(fields))) exit(1);
print(sprintf('%J', fields));
