/// Every word of the support promise, in one place. Email only, Monday to
/// Friday: no other channel and no other hours are promised anywhere, so
/// none may be added here without a new decision.
class SupportCopy {
  const SupportCopy._();

  /// The one support address. Change it here and every screen follows.
  static const String email = 'abdulmueez454@gmail.com';

  static const String screenTitle = 'Support';
  static const String tileSubtitle =
      'Email us. We reply within 4 working hours.';

  static const String heading = 'Need help? Email us.';

  /// The promise, word for word.
  static const String promise =
      'Email us at $email. We reply within 4 working hours, '
      "Monday to Friday. If it's urgent, put URGENT in the subject and we "
      'reply to you first.';

  static const String emailButton = 'Email us';
  static const String copyButton = 'Copy email address';
  static const String copied = 'Copied. Paste it into your email app.';
  static const String noEmailApp =
      "We couldn't open an email app, so we copied the address. "
      'Paste it into your email app.';
  static const String copyFailed =
      "We couldn't copy it. Please type the address shown above.";

  /// Where to find this screen, for sentences elsewhere that point here.
  static const String whereToFind =
      'You can also find this under More, then Support.';
}
