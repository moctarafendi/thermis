// The application form, used by the registration wizard and the detail page. One file per wizard
// step under ./form; the form rules themselves are plain functions in lib/application-rules.ts.
export { applyServerErrors, emptyApplication, STEP_FIELDS, type AppForm } from "./form/form-utils";
export { GeneralSection } from "./form/general-section";
export { OAuthSection } from "./form/oauth-section";
export { ProvidersSection } from "./form/providers-section";
export { TokenSection } from "./form/token-section";
