/// <reference types="nativewind/types" />

/** The stylesheet NativeWind compiles, imported once for its side effect. */
declare module '*.css';

/** An image Metro bundles: its asset id, for an `Image` source. */
declare module '*.png' {
  const asset: number;
  export default asset;
}
