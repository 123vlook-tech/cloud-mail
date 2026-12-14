export const split = (text: string) => text.toLowerCase().split(/[\s,，;；]+/).filter(Boolean);
export const valid = (address: string) =>
  address.length <= 254 && /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/.test(address);

export type EmailColumn = { label: string; addresses: string[]; invalid: number };
