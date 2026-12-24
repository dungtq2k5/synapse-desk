import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { SmsTemplateName, type SendSmsCommand } from '@synapsedesk/contracts';
import { SmsService } from './sms.service';

const config = (env: Record<string, string>) =>
  ({
    get: (key: string) => env[key],
    getOrThrow: (key: string) => {
      if (env[key] === undefined) throw new Error(`missing ${key}`);
      return env[key];
    },
  }) as unknown as ConfigService;

const command: SendSmsCommand = {
  to: '+84900000000',
  template: SmsTemplateName.PHONE_VERIFICATION,
  data: { code: '123456', expiresInMinutes: 10 },
};

describe('SmsService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('**refuses to send when Twilio is not configured**, naming what to set', async () => {
    const sms = new SmsService(
      config({
        APP_NAME: 'SynapseDesk',
        TWILIO_SID: 'ACx',
        TWILIO_AUTH_TOKEN: '',
      }),
    );

    await expect(sms.send(command)).rejects.toThrow(
      'Twilio is not configured; set TWILIO_SID, TWILIO_AUTH_TOKEN and TWILIO_AUTH_PHONE',
    );
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      'Twilio is not configured — SMS notifications are disabled',
    );
  });

  it.each([
    [
      'no account',
      { TWILIO_AUTH_TOKEN: 'token', TWILIO_AUTH_PHONE: '+15550000000' },
    ],
    [
      'no token',
      { TWILIO_SID: `AC${'0'.repeat(32)}`, TWILIO_AUTH_PHONE: '+15550000000' },
    ],
    [
      'no number',
      { TWILIO_SID: `AC${'0'.repeat(32)}`, TWILIO_AUTH_TOKEN: 'token' },
    ],
  ])('**is off with %s**: all three are needed', async (_, twilio) => {
    const sms = new SmsService(config({ APP_NAME: 'SynapseDesk', ...twilio }));

    await expect(sms.send(command)).rejects.toThrow('Twilio is not configured');
  });

  it('says nothing about configuration when all three are set', () => {
    new SmsService(
      config({
        APP_NAME: 'SynapseDesk',
        TWILIO_SID: `AC${'0'.repeat(32)}`,
        TWILIO_AUTH_TOKEN: 'token',
        TWILIO_AUTH_PHONE: '+15550000000',
      }),
    );

    expect(Logger.prototype.warn).not.toHaveBeenCalled();
  });

  it('**sends the verification code from the configured number**', async () => {
    const sms = new SmsService(
      config({
        APP_NAME: 'SynapseDesk',
        TWILIO_SID: `AC${'0'.repeat(32)}`,
        TWILIO_AUTH_TOKEN: 'token',
        TWILIO_AUTH_PHONE: '+15550000000',
      }),
    );
    const create = jest.fn().mockResolvedValue({});
    Reflect.set(sms, 'client', { messages: { create } });

    await sms.send(command);

    expect(create).toHaveBeenCalledWith({
      from: '+15550000000',
      to: '+84900000000',
      body: '123456 is your SynapseDesk verification code. It expires in 10 minutes.',
    });
    // The log names no whole number.
    expect(Logger.prototype.log).toHaveBeenCalledWith(
      'Sent PHONE_VERIFICATION SMS to +84******0000',
    );
  });
});
