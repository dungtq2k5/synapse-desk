const { getDefaultConfig } = require('expo/metro-config');
const { withNativeWind } = require('nativewind/metro');

/**
 * Expo's Metro config, which finds the npm workspace root by itself, plus
 * NativeWind compiling `src/global.css`. `inlineRem: 16` makes a Tailwind rem
 * 16 px, as in a browser, so `p-4` is the web's 16 px rather than NativeWind's
 * default 14.
 */
module.exports = withNativeWind(getDefaultConfig(__dirname), {
  input: './src/global.css',
  inlineRem: 16,
});
