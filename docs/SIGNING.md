# Code signing

Release builds are signed through [SignPath Foundation](https://signpath.org/),
which signs open-source projects for free. Until the steps below are done, the
build simply skips signing.

## One-off setup

1. Apply at <https://signpath.org/apply> with this repository. Approval is by
   SignPath and can take a while.
2. In SignPath, once approved:
   - Name the project `Winston` (slug `Winston`) and link this GitHub repository
     as a trusted build system.
   - Keep the signing policy called `release-signing`.
   - Set the default artifact configuration to sign the one exe inside the zip
     GitHub hands over:

     ```xml
     <artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
       <zip-file>
         <pe-file path="*.exe" max-matches="1">
           <authenticode-sign/>
         </pe-file>
       </zip-file>
     </artifact-configuration>
     ```
   - Create an API token for a CI user that may submit to `release-signing`.
3. In this repository, under Settings → Secrets and variables → Actions:
   - variable `SIGNPATH_ORG_ID`: your SignPath organisation id
   - secret `SIGNPATH_API_TOKEN`: the API token

## Each release

Publish a release as usual. The build sends two files to SignPath, first
`winston.exe` and then the installer. Approve each one in SignPath when the
email arrives (the build waits up to 20 minutes for each). The signed installer
is then attached to the release.

Only tagged releases are signed. Other builds stay unsigned.
