import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { env } from '../config/env';
import { logger } from '../config/logger';

let sns: SNSClient | null = null;

export async function sendSms(to: string, message: string): Promise<void> {
  if (env.SMS_DRIVER === 'console') {
    logger.info({ to, message }, '[sms:console]');
    return;
  }
  sns ??= new SNSClient({ region: env.AWS_REGION });
  await sns.send(
    new PublishCommand({
      PhoneNumber: to,
      Message: message,
      MessageAttributes: {
        'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' },
      },
    }),
  );
}
