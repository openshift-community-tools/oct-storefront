module github.com/example/oct-example/backend

go 1.22

require github.com/openshift-community-tools/oct-storefront/backend-security-kit v0.3.0

require gopkg.in/yaml.v3 v3.0.1 // indirect

// Template only: builds against the kit in this repository, so CI checks the template
// against the kit it ships with. Delete this line in your extension and run
// `go mod tidy`: the version required above is then downloaded.
replace github.com/openshift-community-tools/oct-storefront/backend-security-kit => ../../../backend-security-kit
