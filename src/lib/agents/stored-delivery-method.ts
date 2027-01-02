/** PAN-8474: older state can hold `channels`, a transport that is gone; it means `auto`. */
export function storedDeliveryMethod<T extends string | null | undefined>(method: T): Exclude<T, 'channels'> | 'auto' {
  return method === 'channels' ? 'auto' : method as Exclude<T, 'channels'>;
}
