import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractFromFile } from '../lib/runtimes.mjs';

const names = (findings) => findings.map(({ type, name, version }) => `${type}:${name}@${version}`);

describe('extractFromFile', () => {
	it('reads version files and package.json engines', () => {
		assert.deepEqual(names(extractFromFile('.nvmrc', 'v18.20.0\n')), ['runtime:node@18.20.0']);
		assert.deepEqual(names(extractFromFile('.tool-versions', 'nodejs 20.1.0\nterraform 1.9.0 # infra\n')), ['runtime:node@20.1.0', 'runtime:terraform@1.9.0']);
		assert.deepEqual(names(extractFromFile('app/package.json', JSON.stringify({ engines: { node: '>=20' }, packageManager: 'pnpm@9.1.0+sha512.abc' }))), ['runtime:node@>=20', 'tooling:pnpm@9.1.0']);
	});

	it('resolves Dockerfile base images, ARG defaults and skips build stages', () => {
		const dockerfile = 'ARG NODE=20\nFROM --platform=linux/amd64 node:${NODE}-alpine AS build\nFROM build AS test\nFROM gcr.io/distroless/nodejs20@sha256:abc\nFROM scratch';
		assert.deepEqual(names(extractFromFile('Dockerfile', dockerfile)), ['container:node@20-alpine', 'container:gcr.io/distroless/nodejs20@sha256:abc']);
		assert.deepEqual(names(extractFromFile('docker-compose.yml', 'services:\n  db:\n    image: localhost:5000/postgres\n')), ['container:localhost:5000/postgres@latest']);
	});

	it('finds Lambda runtimes in serverless, SAM, Terraform and CDK', () => {
		assert.deepEqual(names(extractFromFile('serverless.yml', 'provider:\n  runtime: nodejs18.x\n')), ['lambda:aws-lambda@nodejs18.x']);
		assert.deepEqual(names(extractFromFile('template.yaml', '      Runtime: python3.12\n')), ['lambda:aws-lambda@python3.12']);
		assert.deepEqual(names(extractFromFile('lambda.tf', 'runtime       = "nodejs4.3"\n')), ['lambda:aws-lambda@nodejs4.3']);
		assert.deepEqual(names(extractFromFile('lib/stack.ts', 'runtime: lambda.Runtime.NODEJS_20_X, other: Runtime.PROVIDED_AL2023')), ['lambda:aws-lambda@nodejs20.x', 'lambda:aws-lambda@provided.al2023']);
	});

	it('reads Terraform versions and provider constraints', () => {
		const tf = 'terraform {\n  required_version = "~> 1.9"\n  required_providers {\n    aws = {\n      source  = "hashicorp/aws"\n      version = "~> 5.0"\n    }\n  }\n}';
		assert.deepEqual(names(extractFromFile('versions.tf', tf)), ['tooling:terraform@~> 1.9', 'terraform-provider:hashicorp/aws@~> 5.0']);
	});

	it('reads CI tool versions but skips expressions', () => {
		const workflow = 'steps:\n  - uses: actions/setup-node@v4\n    with:\n      node-version: [18.x, "20.x"]\n      python-version: ${{ matrix.python }}\n';
		assert.deepEqual(names(extractFromFile('.github/workflows/ci.yml', workflow)), ['ci:node@18.x', 'ci:node@20.x']);
	});

	it('reads Java, .NET and Go versions', () => {
		assert.deepEqual(names(extractFromFile('pom.xml', '<properties><java.version>17</java.version></properties>')), ['runtime:java@17']);
		assert.deepEqual(names(extractFromFile('src/App.csproj', '<TargetFrameworks>net6.0;net8.0</TargetFrameworks>')), ['runtime:dotnet@net6.0', 'runtime:dotnet@net8.0']);
		assert.deepEqual(names(extractFromFile('go.mod', 'module x\n\ngo 1.22\ntoolchain go1.22.3\n')), ['runtime:go@1.22', 'tooling:go-toolchain@1.22.3']);
	});
});
