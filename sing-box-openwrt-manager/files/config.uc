'use strict';
import { cursor } from 'uci';
let c = cursor(), pkg = 'sing-box-openwrt-manager', subs = {};
if (!c.load(pkg)) exit(1);
function options(s) {
	let out = {};
	for (let key, val in s)
		if (substr(key, 0, 1) != '.' && type(val) == 'string') out[key] = val;
	return out;
}
c.foreach(pkg, 'subscription', function(s) { subs[s['.name']] = options(s); });
let main = c.get_all(pkg, 'main');
if (!main) exit(1);
print(sprintf('%J', { main: options(main), subs: subs }));
