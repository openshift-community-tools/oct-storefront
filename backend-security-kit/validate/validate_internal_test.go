package validate

import "testing"

// sudo's -s and -i start a shell; the same letters after its command are the command's.
func TestSudoShell(t *testing.T) {
	for _, c := range []struct {
		args []string
		want bool
	}{
		{[]string{"-s"}, true},
		{[]string{"-n", "-i"}, true},
		{[]string{"-u", "root", "-s"}, true},
		{[]string{"--login"}, true},
		{[]string{"--user", "root", "--shell"}, true},
		{[]string{"-u", "nobody", "id", "-s"}, false},
		{[]string{"-uservice", "ls", "-i"}, false},
		{[]string{"--", "echo", "-s"}, false},
		{[]string{"--user=x", "echo", "-i"}, false},
		{[]string{"id"}, false},
	} {
		if got := sudoShell(c.args); got != c.want {
			t.Errorf("sudo %q: got %v, want %v", c.args, got, c.want)
		}
	}
}
