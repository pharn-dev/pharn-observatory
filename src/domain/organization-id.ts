declare const brand: unique symbol;

/** An organization's id as pharn-api issues it. Only `toOrganizationId` makes one. */
export type OrganizationId = string & { readonly [brand]: true };

/** Refuses anything but 1 to 64 letters, digits, `_` and `-`. The error leaves the refused value out. */
export function toOrganizationId(value: string): OrganizationId {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new TypeError("Not an organization id");
  return value as OrganizationId;
}
