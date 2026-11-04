import { Configuration, OAuth2Api, ResponseError } from "@ory/hydra-client-fetch";

export function hydraAdmin(url: string): OAuth2Api {
  return new OAuth2Api(new Configuration({ basePath: url.replace(/\/$/, "") }));
}

export async function isGone(err: unknown): Promise<boolean> {
  return err instanceof ResponseError && (err.response.status === 404 || err.response.status === 410);
}
