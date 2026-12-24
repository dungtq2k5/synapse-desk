import { BadRequestException, type ValidationError } from '@nestjs/common';
import { plainToInstance, Type } from 'class-transformer';
import { IsString, MinLength, validate, ValidateNested } from 'class-validator';
import {
  refusedFields,
  RequestValidationPipe,
} from './request-validation.pipe';

class Attachment {
  @IsString()
  @MinLength(1)
  readonly fileName!: string;
}

class Message {
  @IsString()
  readonly title!: string;

  @ValidateNested({ each: true })
  @Type(() => Attachment)
  readonly attachments!: Attachment[];
}

describe('RequestValidationPipe', () => {
  const body = { title: 5, attachments: [{ fileName: 'a' }, { fileName: 5 }] };

  it('**names each refused field once, a nested one by its path**', async () => {
    const errors: ValidationError[] = await validate(
      plainToInstance(Message, body),
    );

    expect(refusedFields(errors)).toEqual(['title', 'attachments.1.fileName']);
  });

  it('**puts them beside Nest’s own 400**', async () => {
    const refused: unknown = await new RequestValidationPipe()
      .transform(body, { type: 'body', metatype: Message })
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(BadRequestException);
    expect(refused).toMatchObject({
      details: { fields: ['title', 'attachments.1.fileName'] },
      response: {
        statusCode: 400,
        message: expect.arrayContaining(['title must be a string']) as string[],
      },
    });
  });
});
