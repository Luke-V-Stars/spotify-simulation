/**
 * Whether the main pointer is a finger, which in practice means a phone or tablet: a smaller
 * GPU and less memory than a desktop, on a screen dense enough that drawing fewer pixels
 * barely shows. Touchscreen laptops report their mouse or trackpad, so they count as desktops.
 */
export function isTouchFirst() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches);
}
