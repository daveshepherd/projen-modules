import { DependencyType, github } from 'projen';
import {
  AwsCdkTypeScriptApp,
  AwsCdkTypeScriptAppOptions,
  LambdaRuntime,
} from 'projen/lib/awscdk';
import { CdkTypeScriptAppOptions } from './cdk-typescript-app-options';
import { CodeOwners } from '../../components/github/codeowners';
import { CodeQl } from '../../components/github/codeql';
import { Contributing } from '../../components/github/contributing';
import { addDeployments } from '../../components/github/deployments';
import {
  autoMergeOptions,
  configureMergify,
} from '../../components/github/mergify';
import { DEFAULT_PULL_REQUEST_TEMPLATE } from '../../components/github/pull-request-template';
import { Readme, ReadmeOrder } from '../../components/readme';
import { gettingStartedSection } from '../../components/readme/getting-started';
import { mergeOptions } from '../../utils/merge-options';

/**
 * The version of `@aws-cdk/integ-runner` pinned when `experimentalIntegRunner` is enabled.
 */
export const DEFAULT_INTEG_RUNNER_VERSION = '2.205.6';

const INTEG_RUNNER = '@aws-cdk/integ-runner';
const INTEG_TESTS_ALPHA = '@aws-cdk/integ-tests-alpha';

function getOptions(options: CdkTypeScriptAppOptions) {
  const { name } = options;

  const defaults = {
    name,
    defaultReleaseBranch: 'main',
    gitignore: ['.npmrc', '.vscode'],
    githubOptions: {
      pullRequestLintOptions: {
        // GitHub blocks pull_request_target on public repositories by default,
        // and checking the title needs no secrets or write token
        trigger: github.PullRequestLintTrigger.PULL_REQUEST,
      },
    },
    pullRequestTemplateContents: DEFAULT_PULL_REQUEST_TEMPLATE,
    projenrcTs: true,
    // authenticate as the GitHub App, so mergify can approve upgrade pull requests
    projenCredentials: github.GithubCredentials.fromApp({}),
    lambdaOptions: { runtime: LambdaRuntime.NODEJS_26_X },
    jestOptions: { jestVersion: '^30' },
    // match the lambda runtime, unless derived from minNodeVersion; a consumer
    // @types/node in devDeps is added later, so replaces this one
    devDeps: options.minNodeVersion ? [] : ['@types/node@^26'],
    // ts-jest only reports type errors in the files a test run loads, so type-check the whole suite first
    typecheckTests: true,
  } satisfies Partial<CdkTypeScriptAppOptions>;

  const merged = mergeOptions(defaults, options);
  if (merged.workflowNodeVersion || merged.minNodeVersion) {
    return merged;
  }
  // build and test on the Node.js version the functions run on
  return {
    ...merged,
    workflowNodeVersion: lambdaNodeVersion(merged.lambdaOptions?.runtime),
  };
}

/**
 * The Node.js version of a Lambda runtime, such as `26.x` for `nodejs26.x`.
 */
function lambdaNodeVersion(runtime?: LambdaRuntime): string | undefined {
  const major = /^nodejs(\d+)\.x$/.exec(runtime?.functionRuntime ?? '')?.[1];
  return major ? `${major}.x` : undefined;
}

/**
 * A CDK application in TypeScript
 *
 * Defaults to the Node.js 26 Lambda runtime (`lambdaOptions.runtime`) with
 * matching `@types/node`, builds and tests on the runtime's Node.js version
 * (`workflowNodeVersion`), and Jest 30 (`jestOptions.jestVersion`).
 *
 * @pjid cdk-typescript-app
 */
export class CdkTypeScriptApp extends AwsCdkTypeScriptApp {
  readme: Readme;

  constructor(options: CdkTypeScriptAppOptions) {
    const mergedOptions = getOptions(options);

    super({
      ...mergedOptions,
      autoMergeOptions: autoMergeOptions(mergedOptions),
    } as AwsCdkTypeScriptAppOptions);

    // cdk deploy rejects an app with more than one stack unless the stacks are named
    this.cdkTasks.deploy.reset();
    this.cdkTasks.deploy.execArgs(['cdk', 'deploy', '--all'], {
      receiveArgs: true,
    });

    new CodeOwners(this, mergedOptions.codeOwners);
    this.readme = new Readme(this, {
      description: mergedOptions.readme?.description,
    });
    // integ:debug only compares snapshots, so needs no credentials
    const deployingTasks = mergedOptions.experimentalIntegRunner
      ? ' and for the integration test tasks that deploy (`integ:update`, `integ:force`, `integ:watch`)'
      : '';
    this.readme.addSection(
      'Getting Started',
      gettingStartedSection(this, {
        nodeVersion: this.nodeVersion,
        prerequisites: [
          `AWS credentials for the target account, needed to deploy${deployingTasks}`,
        ],
      }),
      { order: ReadmeOrder.INTRODUCTION },
    );
    this.readme.addSection(
      'CDK',
      `Bootstrap each AWS account and region once:

\`\`\`sh
npx cdk bootstrap
\`\`\`

Deploy the app:

\`\`\`sh
npx projen deploy
\`\`\`

This deploys every stack in the app. To deploy a single stack, name it, as in \`npx cdk deploy <stack>\`.`,
      { order: ReadmeOrder.USAGE },
    );
    if (mergedOptions.experimentalIntegRunner) {
      this.configureIntegRunner(
        mergedOptions.integRunnerVersion ?? DEFAULT_INTEG_RUNNER_VERSION,
      );
    }
    if ((mergedOptions.codeql ?? true) && this.github?.workflowsEnabled) {
      new CodeQl(this.github, {
        // integ-runner snapshot assets are bundles of dependencies, renamed on every update
        pathsIgnore: mergedOptions.codeqlPathsIgnore ?? [
          CodeQl.INTEG_SNAPSHOT_PATHS,
        ],
        branches: [mergedOptions.defaultReleaseBranch],
        languages: ['javascript-typescript', 'actions'],
      });
    }
    addDeployments(this, {
      deployments: mergedOptions.deployments ?? [],
      nodeVersion: this.nodeVersion,
      releaseWorkflowName: mergedOptions.releaseWorkflowName,
    });
    Contributing.of(this).configurePullRequestTitle(mergedOptions);
    if (this.autoMerge) {
      configureMergify(this, {
        approvedReviews: mergedOptions.autoMergeOptions?.approvedReviews,
        trustedAuthors: mergedOptions.trustedAuthors,
      });
    }
  }

  /**
   * Pins the integration test dependencies that projen adds at `latest`, as
   * each `@aws-cdk/integ-tests-alpha` release rewrites the bundled assertion
   * code in the snapshots and drifts from `aws-cdk-lib`.
   */
  private configureIntegRunner(integRunnerVersion: string) {
    this.deps.removeDependency(INTEG_RUNNER, DependencyType.DEVENV);
    this.deps.removeDependency(INTEG_TESTS_ALPHA, DependencyType.DEVENV);
    this.deps.addDependency(
      `${INTEG_RUNNER}@${integRunnerVersion}`,
      DependencyType.BUILD,
    );
    this.deps.addDependency(
      `${INTEG_TESTS_ALPHA}@${this.cdkDeps.cdkMinimumVersion}-alpha.0`,
      DependencyType.BUILD,
    );

    this.addTask('integ:force', {
      description:
        "Run integration snapshot tests, forcing tests to run even if there's no changes",
      execArgs: ['integ-runner', '$@', '--language', 'typescript', '--force'],
      receiveArgs: true,
    });
    this.addTask('integ:watch', {
      description: 'Watch the integration snapshot tests',
      execArgs: ['integ-runner', '$@', '--language', 'typescript', '--watch'],
      receiveArgs: true,
    });
    this.addTask('integ:debug', {
      description:
        'Run integration tests with verbose diagnostics and failure artifacts',
      execArgs: [
        'integ-runner',
        '$@',
        '--language',
        'typescript',
        '-vv',
        '--inspect-failures',
      ],
      receiveArgs: true,
    });

    this.readme.addSection(
      'Integration Tests',
      `Integration tests are run by [integ-runner](https://github.com/aws/aws-cdk-cli/tree/main/packages/%40aws-cdk/integ-runner).

These tasks only compare snapshots, so they need no AWS credentials and deploy nothing. \`npx projen test\`, and so \`npx projen build\`, runs \`integ\`:
* \`npx projen integ\` synthesizes each test and compares it with its snapshot.
* \`npx projen integ:debug\` does the same with verbose diagnostics, keeping the generated snapshots of tests that differ.

These tasks deploy to AWS, in the account and region of the current AWS credentials. Each test's stacks are real, so the tasks take minutes and incur AWS costs:
* \`npx projen integ:update\` deploys the tests whose snapshots differ, runs their assertions, destroys the stacks and, if they pass, updates the snapshots.
* \`npx projen integ:force\` deploys every test in the same way, even if its snapshot is unchanged.
* \`npx projen integ:watch\` deploys a single test and redeploys it as its code changes, like \`cdk deploy --watch\`.

\`${INTEG_RUNNER}\` is pinned to \`${integRunnerVersion}\` and \`${INTEG_TESTS_ALPHA}\` to the release matching \`cdkVersion\`, so the upgrade workflow never changes their versions: they only change when \`cdkVersion\` or \`integRunnerVersion\` is changed. This is intended, as each \`${INTEG_TESTS_ALPHA}\` release rewrites the assertion code bundled in the snapshots.

integ-runner ignores changes to asset hashes, so a test whose only change is Lambda code is reported as \`UNCHANGED\` and is not deployed. Run \`npx projen integ:force\` to exercise new Lambda code end to end.`,
      { order: ReadmeOrder.USAGE },
    );
  }
}

export * from './cdk-typescript-app-options';
export * from './deployment-environment';
