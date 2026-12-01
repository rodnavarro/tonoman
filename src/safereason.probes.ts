// Test support: what each leak probe puts in an error text, and the part of it that must not survive anywhere.
// What each probe puts in an error text, and the part of it that must not survive in the worker's log.
export const PROBES: [string, string, string][] = [
  ["a bare IPv4", "connect failed to 10.1.2.3 now", "10.1.2.3"],
  ["an IPv4 with a port", "connect failed to 10.1.2.3:5432", "10.1.2.3"],
  ["an IPv6 address", "connect failed to fe80::1ff:fe23:4567:890a", "fe80"],
  ["an IPv6 address with a port", "connect failed to [::1]:8080", "8080"],
  ["a host and a port", "could not reach vault-db.internal:5432", "vault-db"],
  ["the name after ENOTFOUND", "getaddrinfo ENOTFOUND secret-vault.corp", "secret-vault"],
  ["the address after ECONNREFUSED", "connect ECONNREFUSED 192.168.7.9:443", "192.168"],
  ["an scp-style git address", "fatal: git@github.com:acme/secret-repo.git is not reachable", "secret-repo"],
  ["a short secret key", "bad key sk-short123 in the request", "short123"],
  ["a token=value", "request had token=abcdef0123456789 in it", "abcdef0123456789"],
  ["a password=value", "login failed, password=hunter2", "hunter2"],
  ["a URL with credentials", "push to https://u:pw-secret@git.example.test/x.git refused", "pw-secret"],
  ["a bearer token", "sent Authorization: Bearer abc.def.ghi", "abc.def"],
  ["a turn token", "token tt1.eyJ2IjoxfQ.c2ln was refused", "eyJ2"],
  ["a Windows path", "open C:" + "\\Users\\Rod\\brain\\index.lock failed", "Rod"],
  ["a Unix path", "open /var/lib/tonoman/brain/.git failed", "tonoman"],
  ["a 24+ character secret", "value ABCDEFGHIJKLMNOPQRSTUVWX1234 rejected", "ABCDEFGHIJKLMNOPQRSTUVWX"],
];

