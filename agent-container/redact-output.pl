#!/usr/bin/perl
# Installed as /usr/local/lib/gamut/redact-output and set as CLAUDE_CODE_SHELL_PREFIX: runs one
# shell command and hides the agent's own keys in what it prints (own-keys.ts covers other tools).
# The CLI lets no hook rewrite the output of a command that failed.
use strict;
use warnings;
use IO::Select;
use POSIX qw(:sys_wait_h _exit);

my @keys = grep { length > 20 } map { (split /::/, $ENV{$_} // '')[0] // '' } qw(PROXY_TOKEN PLATFORM_AUTH_TOKEN);
if (!@keys) { exec '/bin/bash', '-c', $ARGV[0] or _exit(127) }

# One pipe when stdout and stderr are the same file, so their lines keep their order.
my $merged = join(':', (stat STDOUT)[0, 1]) eq join(':', (stat STDERR)[0, 1]);
pipe(my $out_r, my $out_w) or die "pipe: $!";
my ($err_r, $err_w);
if ($merged) { ($err_r, $err_w) = ($out_r, $out_w) } else { pipe($err_r, $err_w) or die "pipe: $!" }

my $pid = fork() // die "fork: $!";
if (!$pid) {
  open(STDOUT, '>&', $out_w) && open(STDERR, '>&', $err_w) or _exit(126);
  close $_ for $out_r, $out_w, $err_r, $err_w;
  exec '/bin/bash', '-c', $ARGV[0] or _exit(127);
}
# pgrep -f and pkill -f must find the command's own processes, not this one.
$0 = 'redact-output';
close $_ for \*STDIN, $out_w, $err_w;
for my $signal (qw(TERM INT HUP)) { $SIG{$signal} = sub { kill $signal, $pid } }

my $open = IO::Select->new($merged ? $out_r : ($out_r, $err_r));
my %target = (fileno($out_r) => \*STDOUT, $merged ? () : (fileno($err_r) => \*STDERR));
close STDERR if $merged;
my %pending = map { $_ => '' } keys %target;

# The longest ending of $text that could be the start of a key.
sub key_start {
  my ($text) = @_;
  my $longest = 0;
  for my $key (@keys) {
    my $max = length($key) - 1 < length($text) ? length($key) - 1 : length($text);
    for (my $n = $max; $n > $longest; $n--) {
      $longest = $n if substr($text, -$n) eq substr($key, 0, $n);
    }
  }
  return $longest;
}

# Writes what is pending, except an ending of at least $least characters that could be a key's start.
sub emit {
  my ($fd, $least) = @_;
  $pending{$fd} =~ s/\Q$_\E/[redacted]/g for @keys;
  my $held = key_start($pending{$fd});
  my $text = substr($pending{$fd}, 0, length($pending{$fd}) - ($held >= $least ? $held : 0), '');
  for (my $at = 0; $at < length $text;) {
    my $wrote = syswrite($target{$fd}, $text, length($text) - $at, $at);
    if (defined $wrote) { $at += $wrote } elsif (!$!{EINTR}) { last }
  }
}

sub forward {
  my ($handle) = @_;
  my $fd = fileno $handle;
  my $read = sysread($handle, $pending{$fd}, 65536, length $pending{$fd});
  return if !defined $read && $!{EINTR};
  emit($fd, $read ? 1 : 1e9);
  if (!$read) { $open->remove($handle); close $target{$fd} }
}

my $status;
while ($open->count) {
  forward($_) for $open->can_read(0.05);
  if (waitpid($pid, WNOHANG) == $pid) { $status = $?; last }
}
if (!defined $status) { waitpid($pid, 0); $status = $? }

# What the command wrote before it exited fits in the pipe, so two reads reach it or the end.
for (1, 2) { forward($_) for $open->can_read(0) }
$SIG{$_} = 'DEFAULT' for qw(TERM INT HUP);
# Something it left running still holds the pipe: a copy keeps filtering while the command returns.
# A short ending is ordinary text far more often than a key cut there, so it goes out now.
emit(fileno $_, 8) for $open->handles;
if ($open->count && !(fork() // 0)) {
  while ($open->count) { forward($_) for $open->can_read }
}
_exit($status & 127 ? 128 + ($status & 127) : $status >> 8);
