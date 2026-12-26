import {
  CfnOutput,
  CfnParameter,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  aws_cognito,
  aws_dynamodb,
  aws_iam,
  aws_lambda,
  aws_lambda_nodejs,
  aws_logs,
  aws_s3,
} from "aws-cdk-lib";
import * as cdk from "aws-cdk-lib";
import * as logs from "aws-cdk-lib/aws-logs";
import * as amplify from "aws-cdk-lib/aws-amplify";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import { HttpUserPoolAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { Construct } from "constructs";
import * as path from "path";

const BACKEND_DIR = path.join(__dirname, "..", "..", "backend");

const DEFAULT_OCR_MODEL_ID = "qwen.qwen3-vl-235b-a22b"; // plain id, verified callable (the us.-prefixed profile form is NOT available in this account)
const DEV_ORIGINS = ["http://localhost:5173", "https://localhost:5173"];

export interface SaucyChefStackProps extends StackProps {
  /** Amplify web origin for CORS lock-down. Undefined = first deploy (CORS "*" fallback). */
  readonly webOrigin?: string;
  /** Override the OCR model id (`cdk deploy -c ocrModelId=<id>`). */
  readonly ocrModelId?: string;
}

export class SaucyChefStack extends Stack {
  constructor(scope: Construct, id: string, props: SaucyChefStackProps) {
    super(scope, id, props);

    // ------------------------------------------------------- model parameter
    // Also surfaced as a template parameter so the value is recorded in the
    // template; the Lambda env + IAM grant use the concrete synth-time value
    // (context prop or the same default).
    new CfnParameter(this, "ocrModelId", {
      type: "String",
      default: props.ocrModelId ?? DEFAULT_OCR_MODEL_ID,
      description: "Bedrock model id used by the OCR processor Lambda (env OCR_MODEL_ID)",
    });
    const ocrModelId = props.ocrModelId ?? DEFAULT_OCR_MODEL_ID;
    const modelArn = `arn:${this.partition}:bedrock:${this.region}::foundation-model/${ocrModelId}`;

    // --------------------------------------------------------------- DynamoDB
    const table = new aws_dynamodb.TableV2(this, "Table", {
      partitionKey: { name: "PK", type: aws_dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: aws_dynamodb.AttributeType.STRING },
      billing: aws_dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      // Deletion protection is deliberately OFF for the MVP so `cdk destroy`
      // needs no manual step. Turn it on before real data lands (PITR is on).
      deletionProtection: false,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // -------------------------------------------------------------------- S3
    // Shared CORS origins (S3 presigned POST/GET need bucket CORS too — the
    // browser enforces it against the bucket, not the API Gateway).
    // `webOrigin` accepts a comma-separated list (Amplify branch URL plus
    // e.g. a custom domain); extra custom origins must be listed there:
    const allowedOrigins = props.webOrigin
      ? [...props.webOrigin.split(",").map((s) => s.trim()).filter(Boolean), ...DEV_ORIGINS]
      : ["*"];
    const bucket = new aws_s3.Bucket(this, "Images", {
      versioned: true,
      encryption: aws_s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: aws_s3.BlockPublicAccess.BLOCK_ALL,
      // Direct browser uploads: presigned POST from the SPA (and presigned
      // GETs, e.g. fetch-based image loads).
      cors: [
        {
          allowedMethods: [aws_s3.HttpMethods.POST, aws_s3.HttpMethods.GET],
          allowedOrigins,
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
      removalPolicy: RemovalPolicy.DESTROY, // MVP: destroy wipes objects (autoDeleteObjects below)
      autoDeleteObjects: true,
    });

    // --------------------------------------------------------------- Cognito
    const userPool = new aws_cognito.UserPool(this, "UserPool", {
      userPoolName: "saucy-chef-mvp",
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 8,
        requireSymbols: false,
        requireDigits: true,
        requireUppercase: false,
        requireLowercase: false,
      },
      accountRecovery: aws_cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const client = userPool.addClient("WebClient", {
      userPoolClientName: "saucy-chef-web",
      generateSecret: false,
      authFlows: {
        userSrp: true, // what Amplify JS v6 uses in the SPA
        userPassword: true, // USER_PASSWORD_AUTH (smoke tests)
        adminUserPassword: true, // ADMIN_USER_PASSWORD_AUTH (smoke tests)
      },
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      readAttributes: new aws_cognito.ClientAttributes()
        .withStandardAttributes({ email: true, emailVerified: true }),
      writeAttributes: new aws_cognito.ClientAttributes()
        .withStandardAttributes({ email: true }),
    });

    // --------------------------------------------------------------- Amplify
    const amplifyApp = new amplify.CfnApp(this, "AmplifyApp", {
      name: "saucy-chef-spa",
      description: "saucy-chef web SPA (manually deployed zip)",
      platform: "WEB",
      // SPA rewrite, exactly as the Amplify console's per-branch SPA toggle
      // sets it: 200-rewrite for extensionless SPA paths only (the regexp
      // excludes real asset extensions so /assets/* still resolves).
      customRules: [
        {
          source:
            "</^[^.]+$|\\.(?!(css|gif|ico|jpg|jpeg|png|svg|txt|eot|woff|woff2|ttf|map|json|webp|mjs|wasm|webmanifest)$)([?%/+].*)?$/>",
          target: "/index.html",
          status: "200",
        },
      ],
    });
    const branch = new amplify.CfnBranch(this, "MainBranch", {
      appId: amplifyApp.attrAppId,
      branchName: "main",
      enableAutoBuild: false, // built zip deployed manually (scripts/deploy-frontend.sh)
    });
    const webOriginOutput = `https://main.${amplifyApp.attrDefaultDomain}`;

    // --------------------------------------------------------------- Lambdas
    const env = {
      TABLE_NAME: table.tableName,
      BUCKET_NAME: bucket.bucketName,
    };
    const commonBundling = { minify: false, sourceMap: true } as const;

    // Explicit log groups with one-week retention (cheaper than the shared
    // logRetention custom resource, which caused a circular dependency once
    // the lambdas reference each other via env vars / invoke grants).
    const weekLog = (id: string) =>
      new logs.LogGroup(this, id, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
    const processorLog = weekLog("ProcessorLog");
    const apiLog = weekLog("ApiLog");

    const processor = new aws_lambda_nodejs.NodejsFunction(this, "Processor", {
      runtime: aws_lambda.Runtime.NODEJS_22_X,
      entry: path.join(BACKEND_DIR, "src", "lambdas", "processor.ts"),
      handler: "handler",
      depsLockFilePath: path.join(BACKEND_DIR, "package-lock.json"),
      architecture: aws_lambda.Architecture.ARM_64,
      memorySize: 1024,
      timeout: Duration.minutes(5),
      environment: {
        ...env,
        OCR_MODEL_ID: ocrModelId,
        MAX_DOC_BYTES: "102400",
      },
      bundling: {
        ...commonBundling,
        // sharp ships native binaries: esbuild alone would pull darwin ones.
        // Bundling inside Docker (arm64 container on this Apple Silicon Mac)
        // yields linux-arm64 binaries matching the Lambda architecture.
        nodeModules: ["sharp"],
        forceDockerBundling: true,
      },
      logGroup: processorLog,
    });
    bucket.grantReadWrite(processor);
    table.grantFullAccess(processor);
    processor.addToRolePolicy(
      new aws_iam.PolicyStatement({
        actions: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
        resources: [modelArn, `arn:${this.partition}:bedrock:${this.region}::foundation-model/*`],
      }),
    );

    const apiFn = (
      constructId: string,
      file: string,
      extras: Omit<aws_lambda_nodejs.NodejsFunctionProps, "entry" | "handler" | "runtime" | "depsLockFilePath" | "bundling"> = {},
    ) =>
      new aws_lambda_nodejs.NodejsFunction(this, constructId, {
        runtime: aws_lambda.Runtime.NODEJS_22_X,
        entry: path.join(BACKEND_DIR, "src", "lambdas", `${file}.ts`),
        handler: "handler",
        depsLockFilePath: path.join(BACKEND_DIR, "package-lock.json"),
        architecture: aws_lambda.Architecture.X86_64,
        memorySize: 256,
        timeout: Duration.seconds(10),
        environment: env,
        bundling: commonBundling,
        logGroup: apiLog,
        ...extras,
      });

    const uploadUrl = apiFn("UploadUrl", "upload-url");
    const downloadUrls = apiFn("DownloadUrls", "download-urls");
    const createRecipe = apiFn("CreateRecipe", "create-recipe", {
      environment: {
        ...env,
        PROCESSOR_FUNCTION_NAME: processor.functionName,
      },
      timeout: Duration.seconds(15),
    });
    const manifest = apiFn("Manifest", "manifest");
    const getRecipe = apiFn("GetRecipe", "get-recipe");
    const deleteRecipe = apiFn("DeleteRecipe", "delete-recipe");
    const madeRecipe = apiFn("MadeRecipe", "made-recipe");

    for (const fn of [uploadUrl, downloadUrls, createRecipe, manifest, getRecipe, deleteRecipe, madeRecipe]) {
      table.grantReadWriteData(fn);
    }
    // Presigning is local, but S3 evaluates the signing credentials' IAM
    // policy when a presigned POST/GET is used: upload-url needs PutObject
    // for the presigned POST, get-recipe/download-urls need GetObject.
    bucket.grantPut(uploadUrl);
    bucket.grantRead(getRecipe);
    bucket.grantRead(downloadUrls);
    bucket.grantRead(createRecipe); // HeadObject-validates each image
    // create-recipe kicks off the async OCR run (processor.grantInvoke puts
    // lambda:InvokeFunction on create-recipe's role).
    processor.grantInvoke(createRecipe);

    // ------------------------------------------------------------------- API
    const httpApi = new apigwv2.HttpApi(this, "Api", {
      apiName: "saucy-chef-mvp",
      defaultAuthorizer: new HttpUserPoolAuthorizer("CogAuth", userPool, {
        userPoolClients: [client],
      }),
      corsPreflight: {
        allowOrigins: allowedOrigins,
        allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.DELETE],
        allowHeaders: ["Authorization", "Content-Type"],
        // A wildcard origin cannot be paired with allowCredentials.
        allowCredentials: !allowedOrigins.includes("*"),
        maxAge: Duration.hours(1),
      },
    });

    const addRoute = (constructId: string, routeKey: apigwv2.HttpRouteKey, fn: aws_lambda.IFunction) =>
      new apigwv2.HttpRoute(this, constructId, {
        httpApi,
        routeKey,
        integration: new HttpLambdaIntegration(`${constructId}-int`, fn),
      });

    addRoute("RouteUploadUrl", apigwv2.HttpRouteKey.with("/images/upload-url", HttpMethod.POST), uploadUrl);
    addRoute("RouteDownloadUrls", apigwv2.HttpRouteKey.with("/images/download-urls", HttpMethod.POST), downloadUrls);
    addRoute("RouteCreateRecipe", apigwv2.HttpRouteKey.with("/recipes", HttpMethod.POST), createRecipe);
    addRoute("RouteManifest", apigwv2.HttpRouteKey.with("/recipes/manifest", HttpMethod.GET), manifest);
    addRoute("RouteGetRecipe", apigwv2.HttpRouteKey.with("/recipes/{recipeId}", HttpMethod.GET), getRecipe);
    addRoute("RouteDeleteRecipe", apigwv2.HttpRouteKey.with("/recipes/{recipeId}", HttpMethod.DELETE), deleteRecipe);
    addRoute("RouteMadeRecipe", apigwv2.HttpRouteKey.with("/recipes/{recipeId}/made", HttpMethod.POST), madeRecipe);

    // --------------------------------------------------------------- outputs
    // CfnOutput ids match infra/outputs.json keys exactly (deploy uses
    // `cdk deploy --outputs-file` and scripts/write-outputs.js flattens them).
    const out = (key: string, value: string) =>
      new CfnOutput(this, key, { value, exportName: `saucy-chef-mvp-${key}` });
    out("apiUrl", httpApi.url!);
    out("userPoolId", userPool.userPoolId);
    out("userPoolWebClientId", client.userPoolClientId);
    out("webOrigin", webOriginOutput);
    out("bucket", bucket.bucketName);
    out("tableName", table.tableName);
    // Not copied into outputs.json (contract keys are fixed); picked up by
    // write-outputs.mjs for infra/build/amplify.json (deploy-frontend.sh).
    out("amplifyAppId", amplifyApp.attrAppId);
  }

  get amplifyBranch(): amplify.CfnBranch {
    return this.node.findChild("MainBranch") as amplify.CfnBranch;
  }
}
