const theme = require('./src/theme/theme.json');

/**
 * The design tokens as Tailwind's theme, as on the web: every color utility is
 * a SEMANTIC token (`bg-primary`, `text-muted-foreground`), Tailwind's own
 * palette is replaced, so `bg-teal-700` is not a utility; an opaque color takes
 * an opacity modifier (`bg-primary/90`), as on the web; and the radius scale
 * is the web's, around one `--radius`. Spacing and type sizes are Tailwind's
 * defaults, which the web uses too; `inlineRem: 16` in `metro.config.js` keeps
 * them in the web's pixels.
 *
 * `src/theme/theme.json` and the variables in `src/theme/tokens.css` come from
 * `npm run tokens`.
 *
 * @type {import('tailwindcss').Config}
 */
module.exports = {
  content: ['./src/**/*.{ts,tsx}'],
  presets: [require('nativewind/preset')],
  darkMode: 'media',
  theme: {
    colors: {
      transparent: 'transparent',
      ...Object.fromEntries(
        Object.entries(theme.colors).map(([name, form]) => [
          name,
          form === 'channels'
            ? `rgb(var(--${name}) / <alpha-value>)`
            : `var(--${name})`,
        ]),
      ),
    },
    borderRadius: {
      none: '0px',
      sm: `${theme.radius - 4}px`,
      md: `${theme.radius - 2}px`,
      lg: `${theme.radius}px`,
      xl: `${theme.radius + 4}px`,
      full: '9999px',
    },
    // Under `extend`, because NativeWind's preset sets these there, and an
    // `extend` key wins over `theme`: there, Android's `sans` is the system font.
    extend: {
      fontFamily: {
        sans: ['Inter'],
        mono: ['JetBrainsMono'],
        // Google's button is set in Roboto, Android's own sans-serif.
        google: ['sans-serif'],
      },
    },
  },
};
