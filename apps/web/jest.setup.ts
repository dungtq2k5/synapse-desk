import '@testing-library/jest-dom';

// jsdom defines `scrollTo` but reports it as not implemented (through
// `console.error`) when it's called: a component that scrolls the page after
// an action (`organization-create.tsx`) would log in every row that takes the
// action. Scrolling has nothing to assert in jsdom, so it does nothing here.
if (typeof window !== 'undefined') {
  window.scrollTo = () => undefined;
}
