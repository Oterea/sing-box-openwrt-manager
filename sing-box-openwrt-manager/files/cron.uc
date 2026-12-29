// Numeric five-field cron. The caller provides one local timestamp per tick.
// Exit 0 for due, 1 for not due, 2 for malformed input.
function matches(field, value, lo, hi, sunday) {
	let found = false;
	for (let item in split(field, ',')) {
		let parts = match(item, /^(\*|[0-9]+(-[0-9]+)?)(\/[0-9]+)?$/);
		if (!parts) exit(2);
		let range = split(parts[1], '-');
		let step = parts[3] ? int(substr(parts[3], 1), 10) : 1;
		let start = range[0] == '*' ? lo : int(range[0], 10);
		let end = range[1] ? int(range[1], 10) : (range[0] == '*' || parts[3] ? hi : start);
		if (step < 1 || start < lo || end > hi || end < start) exit(2);
		if (value >= start && value <= end && (value - start) % step == 0) found = true;
		if (sunday && value == 0 && end == 7 && (7 - start) % step == 0) found = true;
	}
	return found;
}
let fields = split(trim(ARGV[0]), /\s+/), clock = split(ARGV[1], ' ');
if (length(fields) != 5 || length(clock) != 5) exit(2);
let lo = [0,0,1,1,0], hi = [59,23,31,12,7], ok = [];
for (let i = 0; i < 5; i++)
	push(ok, matches(fields[i], int(clock[i], 10), lo[i], hi[i], i == 4));
let day = (index(fields[2], '*') == 0 || index(fields[4], '*') == 0)
	? ok[2] && ok[4] : ok[2] || ok[4];
exit(ok[0] && ok[1] && day && ok[3] ? 0 : 1);
