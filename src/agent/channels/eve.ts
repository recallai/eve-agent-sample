import { eveChannel } from "eve/channels/eve";
import { sameSecret } from "../../security.ts";

// No anonymous/localDev fallback: even local callers need the service credential.
export default eveChannel({
  auth: async (request) => {
    const expected = process.env.EVE_API_KEY ?? "";
    if (
      expected.length < 32 ||
      !sameSecret(request.headers.get("authorization") ?? "", `Bearer ${expected}`)
    )
      return null;
    return {
      principalId: "meeting-service",
      principalType: "service",
      authenticator: "meeting-service",
      attributes: {},
    };
  },
});
