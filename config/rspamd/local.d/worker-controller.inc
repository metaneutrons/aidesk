# The controller answers aidesk: checks (/checkv2) and learning (/learnspam, /learnham). It is reached only
# inside the Compose network. Its password comes from RSPAMD_PASSWORD (Rspamd reads RSPAMD_* variables as
# env.*), and replaces the default password of the image.
password = "{= env.PASSWORD =}";
enable_password = "{= env.PASSWORD =}";
# Clients must not name files or shared memory for Rspamd to read.
allow_file_and_shm_inputs = false;
