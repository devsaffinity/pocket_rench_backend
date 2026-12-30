# Deploying to AWS

## Architecture

```
Route 53 ─► ALB (HTTPS, ACM cert, WebSocket support, sticky sessions)
              └─► ECS Fargate service "api"     (node dist/src/server.js, 2+ tasks, RUN_WORKER_IN_API=false)
            ECS Fargate service "worker"         (node dist/src/worker.js, 1 task)
MongoDB Atlas (same region, private endpoint / VPC peering)
ElastiCache Redis (sockets fan-out, job queue, rate limits)
S3 bucket (private) + CloudFront (serves only the public/ prefix)
SES (email) · SNS (SMS) · Firebase (push) · Stripe (payments)
Secrets Manager (all secrets) · CloudWatch Logs & alarms · ECR (images)
```

Both services use the **same Docker image**. The worker task overrides the command with `node dist/src/worker.js`.

## One-time setup

1. **ECR**: create repository `pocketwrench-backend`.
2. **MongoDB Atlas**: create the cluster in the same region as ECS (e.g. `us-east-1`), enable private endpoint / peering with the VPC, and create a DB user. Put the connection string in Secrets Manager as `MONGODB_URI`. Turn on Atlas continuous backups.
3. **ElastiCache Redis**: small single-node cluster (`cache.t4g.micro` is enough for beta) in private subnets. Set `REDIS_URL=redis://<endpoint>:6379`.
4. **S3 + CloudFront**:
   - Bucket with *Block all public access* on.
   - CloudFront distribution with the bucket as origin (Origin Access Control). Restrict the distribution with a behavior for `public/*` only; the default behavior denies everything.
   - Set `S3_BUCKET` and `PUBLIC_MEDIA_BASE_URL=https://<distribution>.cloudfront.net`.
   - Bucket CORS (the mobile app uploads directly with presigned PUT):
     ```json
     [{ "AllowedMethods": ["PUT"], "AllowedOrigins": ["*"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3000 }]
     ```
   - Lifecycle rule: abort incomplete multipart uploads after 1 day.
5. **SES**: verify the sending domain (DKIM) and request production access. Set `EMAIL_DRIVER=ses`, `EMAIL_FROM`.
6. **SNS SMS**: request production SMS access; for US numbers register a toll-free number or 10DLC campaign. Set `SMS_DRIVER=sns`.
7. **Firebase**: create a project, add the iOS (APNs key) and Android apps, download a service-account JSON, base64 it into `FIREBASE_SERVICE_ACCOUNT_BASE64`, and set `PUSH_DRIVER=fcm`.
8. **Stripe**:
   - Activate the account and enable **Connect** (Express accounts, platform in the US).
   - Webhook endpoint `https://api.<domain>/api/v1/webhooks/stripe` with events
     `payment_intent.succeeded`, `payment_intent.processing`, `payment_intent.payment_failed`, `charge.dispute.created`, `charge.dispute.closed` → `STRIPE_WEBHOOK_SECRET`.
   - Connect webhook endpoint `https://api.<domain>/api/v1/webhooks/stripe-connect` ("events on connected accounts") with
     `account.updated`, `account.external_account.created`, `account.external_account.updated`, `payout.created`, `payout.updated`, `payout.paid`, `payout.failed`, `payout.canceled` → `STRIPE_CONNECT_WEBHOOK_SECRET`.
   - Apple Pay: register the merchant ID and domain in Stripe, set `APPLE_MERCHANT_ID`.
   - Set `PAYMENTS_DRIVER=stripe`, `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_CONNECT_RETURN_URL`/`REFRESH_URL` (app universal links).
9. **Secrets Manager**: store every secret from `.env.example` (JWT secrets, Mongo URI, Stripe keys, Firebase JSON). Reference them in the task definitions' `secrets`.
10. **ECS**:
    - Cluster (Fargate), task role with `s3:PutObject/GetObject/DeleteObject` on the bucket, `ses:SendEmail`, `sns:Publish`; execution role with Secrets Manager read.
    - Task definitions `pocketwrench-api` (port 4000, 0.5 vCPU/1 GB) and `pocketwrench-worker` (command override, 0.25 vCPU/0.5 GB). Environment `NODE_ENV=production`, `RUN_WORKER_IN_API=false`, `STORAGE_DRIVER=s3`, `API_PUBLIC_URL=https://api.<domain>`.
    - Services: `api` behind the ALB target group (health check path `/ready`), desired count 2; `worker` with desired count 1, no load balancer.
11. **ALB**: HTTPS listener with the ACM certificate, idle timeout 60 s, **stickiness enabled** on the target group (Socket.IO long-polling fallback needs it).
12. **Seed master data** once: run a one-off ECS task with command `node dist/scripts/seed.js`.
13. **GitHub Actions**: create an IAM OIDC role for the repo and set repository variables
    `AWS_REGION`, `AWS_DEPLOY_ROLE_ARN`, `ECR_REPOSITORY`, `ECS_CLUSTER`, `ECS_API_SERVICE`, `ECS_WORKER_SERVICE`. Then run the **Deploy** workflow.

## Environments

Use separate stacks for `staging` and `production` (separate Atlas DBs, buckets, Stripe test vs live keys). Staging can keep `PAYMENTS_DRIVER=stripe` with **test** keys so the mobile team uses real PaymentSheet flows.

## Monitoring

- CloudWatch alarms: ALB 5xx rate, target response time, ECS CPU/memory, worker task count < 1.
- Logs are JSON (pino); filter by `level >= 50` for errors.
- Atlas alerts: connections, disk, slow queries.

## Rough monthly cost (beta)

Fargate (2 small API tasks + 1 worker) ~$35–45 · ALB ~$20 · ElastiCache micro ~$12 · Atlas M10 ~$60 (or a smaller tier for beta) · S3/CloudFront/SES/SNS usually < $10 at beta volume.
