import { Configuration, OAuth2Api, ResponseError } from "@ory/hydra-client-fetch";
import { serviceFetch } from "@thermis/server-kit";

/** Hydra admin client: every call gives up after `timeoutMs` and carries the request id. */
export function hydraAdmin(url: string, timeoutMs = 10_000): OAuth2Api {
  return new OAuth2Api(new Configuration({ basePath: url.replace(/\/$/, ""), fetchApi: serviceFetch({ timeoutMs }) }));
}

export async function isGone(err: unknown): Promise<boolean> {
  return err instanceof ResponseError && (err.response.status === 404 || err.response.status === 410);
}
