import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PASSWORD_RULES } from './password-rules';

describe('the password checklist', () => {
  // The document's pattern for ResetPasswordDto.newPassword, as auth-service
  // enforces it.
  const document = JSON.parse(
    readFileSync(
      join(__dirname, '../../../docs/reference/openapi.json'),
      'utf8',
    ),
  ) as {
    components: {
      schemas: Record<
        string,
        { properties: Record<string, { pattern?: string }> }
      >;
    };
  };
  const serverRule = new RegExp(
    document.components.schemas.ResetPasswordDto.properties.newPassword
      .pattern as string,
  );

  it.each([
    'Correct-Horse1',
    'Abcdefg1€',
    'abcdefg1!',
    'ABCDEFG1!',
    'Abcdefgh!',
    'Abc1!',
    'Abcdefg1 ',
    'Abcdefg1£',
    'Abcdefg1\\',
    'Abcdefg1§',
  ])('agrees with the server on %j', (password) => {
    expect(PASSWORD_RULES.every((rule) => rule.test(password))).toBe(
      serverRule.test(password),
    );
  });
});
