# The only client is aidesk, which hands over mail that others delivered. Its address in the Compose network is
# never the sender's, so no network counts as local: otherwise Rspamd would take every mail without an IP header
# for one sent from here and skip most of its checks.
local_addrs = [];
# Block lists answer only a resolver of its own (Spamhaus answers 127.255.255.254 to queries that come through large
# public resolvers): the Unbound service of the profile resolves for Rspamd.
dns {
  nameserver = ["rspamd-resolver:53"];
}
