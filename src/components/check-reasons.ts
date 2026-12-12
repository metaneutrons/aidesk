// The codes of the checks of an inbound connection and the texts that name them, shared by the desk
// and the junk list. A code without a text is shown as it is.
export const checkReasons: Record<string, string> = {
  dmarc_reject: "checkReason_dmarc_reject",
  dmarc_quarantine: "checkReason_dmarc_quarantine",
  dmarc_fail: "checkReason_dmarc_fail",
  spf_fail: "checkReason_spf_fail",
  spf_softfail: "checkReason_spf_softfail",
  spf_permerror: "checkReason_spf_permerror",
  dkim_fail: "checkReason_dkim_fail",
  arc_fail: "checkReason_arc_fail",
  arc_trusted: "checkReason_arc_trusted",
};
export const checkFailures: Record<string, string> = {
  no_address: "checkFailure_no_address",
  no_trusted_result: "checkFailure_no_trusted_result",
  not_checked: "checkFailure_not_checked",
  temperror: "checkFailure_temperror",
  temperr: "checkFailure_temperror",
  check_error: "checkFailure_check_error",
};
export const checkMethods: Record<string, string> = {
  spf: "SPF",
  dkim: "DKIM",
  dmarc: "DMARC",
  arc: "ARC",
};
