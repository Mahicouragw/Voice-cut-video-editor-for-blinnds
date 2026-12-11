const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

test('published release deployments use the tested artifact and a permitted branch ref',()=>{
 const root=path.join(__dirname,'..','.github','workflows');
 const site=fs.readFileSync(path.join(root,'deploy-pages.yml'),'utf8');
 const release=fs.readFileSync(path.join(root,'release-pages.yml'),'utf8');
 assert.match(site,/release:\s*\n\s*types: \[published\]/);
 assert.match(site,/github\.event_name != 'release'.*github\.ref == 'refs\/heads\/main'/);
 assert.match(release,/workflow_run:/);
 assert.match(release,/github\.event\.workflow_run\.event == 'release'.*github\.event\.workflow_run\.conclusion == 'success'/);
 assert.match(release,/run-id: \$\{\{ github\.event\.workflow_run\.id \}\}/);
 assert.match(release,/uses: actions\/upload-pages-artifact@v3/);
 assert.match(release,/uses: actions\/deploy-pages@v4/);
});
