# The only client is aidesk, which hands over mail that others delivered. Its address in the Compose network is
# never the sender's, so no network counts as local: otherwise Rspamd would take every mail without an IP header
# for one sent from here and skip most of its checks.
local_addrs = [];
