export const STAFF_SIGNUP_DOMAIN = "fimmick.com";

export function isStaffSignupEmail(email: unknown) {
  return (
    typeof email === "string" && email.trim().toLowerCase().endsWith(`@${STAFF_SIGNUP_DOMAIN}`)
  );
}
