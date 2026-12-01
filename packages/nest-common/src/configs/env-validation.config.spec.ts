import { ConfigModule } from '@nestjs/config';
import Joi from 'joi';
import { ENV_VALIDATION_OPTIONS } from './env-validation.config';

describe('ENV_VALIDATION_OPTIONS', () => {
  const schema = Joi.object({
    ENV_PIN_NAME: Joi.string().required(),
    ENV_PIN_PORT: Joi.number().port().required(),
  });
  const boot = () =>
    ConfigModule.forRoot({
      ignoreEnvFile: true,
      validationSchema: schema,
      validationOptions: ENV_VALIDATION_OPTIONS,
    });

  afterEach(() => {
    delete process.env.ENV_PIN_NAME;
    delete process.env.ENV_PIN_PORT;
    delete process.env.ENV_PIN_UNDECLARED;
  });

  it('lets a variable the schema does not declare pass', async () => {
    process.env.ENV_PIN_NAME = 'gateway';
    process.env.ENV_PIN_PORT = '3000';
    process.env.ENV_PIN_UNDECLARED = 'anything';

    await expect(boot()).resolves.toBeDefined();
  });

  it('names every bad variable when the boot fails, not only the first', async () => {
    process.env.ENV_PIN_PORT = 'not-a-port';

    await expect(boot()).rejects.toThrow(
      /ENV_PIN_NAME[\s\S]*is required[\s\S]*ENV_PIN_PORT[\s\S]*must be a number/,
    );
  });
});
