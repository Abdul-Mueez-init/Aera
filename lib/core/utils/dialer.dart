import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

/// Opens the phone's dialler with [phone] filled in. False when it could not.
///
/// Launches without asking `canLaunchUrl` first: that check needs a `tel`
/// entry in the Android manifest and Info.plist and answers false without it,
/// while launching needs neither.
Future<bool> dialPhone(String phone) async {
  try {
    return await launchUrl(
      Uri(scheme: 'tel', path: phone.replaceAll(' ', '')),
    );
  } catch (_) {
    return false;
  }
}

/// A provider so widget tests can record calls instead of launching.
final dialerProvider = Provider<Future<bool> Function(String)>(
  (ref) => dialPhone,
);
