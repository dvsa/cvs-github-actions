import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { input, main } from './lib/actions.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const templateDir = path.join(here, '..', 'docusaurus', 'template');

main(async () => {
	const inventory = path.resolve(input('inventory'));
	const docsPath = path.resolve(input('docs-path'));
	const staticPath = path.resolve(input('static-path', 'website/static'));
	const dataPath = input('data-path', 'dependency-inventory/inventory.json').replace(/^\/+/, '');
	const title = input('title', 'Dependency inventory');

	const dataFile = path.join(staticPath, dataPath);
	await fs.mkdir(path.dirname(dataFile), { recursive: true });
	await fs.copyFile(inventory, dataFile);

	const componentDir = path.join(docsPath, '_dependency-inventory');
	await fs.mkdir(componentDir, { recursive: true });
	await fs.copyFile(path.join(templateDir, 'DependencyInventory.jsx'), path.join(componentDir, 'DependencyInventory.jsx'));
	await fs.copyFile(path.join(templateDir, 'styles.module.css'), path.join(componentDir, 'styles.module.css'));
	await fs.copyFile(path.join(here, 'lib', 'version-range.mjs'), path.join(componentDir, 'versionRange.mjs'));

	const page = (await fs.readFile(path.join(templateDir, 'index.mdx'), 'utf8'))
		.replace('title: __TITLE__', `title: ${JSON.stringify(title)}`)
		.replaceAll('__TITLE__', title.replace(/[<>{}]/g, ''))
		.replace('__DATA_URL__', `/${dataPath}`);
	await fs.writeFile(path.join(docsPath, 'index.mdx'), page);

	console.log(`Installed dependency inventory page at ${path.relative(process.cwd(), docsPath)} with data at ${path.relative(process.cwd(), dataFile)}`);
});
