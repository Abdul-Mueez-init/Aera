import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:image_picker/image_picker.dart';
import 'package:intl/intl.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_button.dart';
import '../../../core/widgets/aera_text_field.dart';
import '../../customers/data/customers_repository.dart';
import '../../technician/data/technician_repository.dart';
import '../../technician/outbox/job_outbox.dart';
import '../../technician/outbox/outbox_item.dart';
import '../../technician/outbox/outbox_photos.dart';
import '../../technician/outbox/technician_writes.dart';
import '../../technician/providers/technician_read_providers.dart';
import '../data/equipment_repository.dart';
import '../providers/equipment_provider.dart';

/// What the add-unit sheet hands back: the created unit when the save was
/// sent (null [unit] when it was sent behind earlier waiting writes, so no
/// reply came back to this sheet), or [queued] when the unit was saved on
/// the phone to send later. [label] is the plain-words unit name either way.
class AddEquipmentResult {
  const AddEquipmentResult({
    this.unit,
    this.queued = false,
    required this.label,
  });

  final Equipment? unit;
  final bool queued;
  final String label;
}

/// Bottom sheet for adding a unit to the job's address, photo first.
///
/// Step 1 sends the nameplate photo through the offline outbox (task
/// 1.13b3a) and keeps the storage key the backend confirmed. Step 2
/// confirms type / make / model / serial and creates the unit with that
/// key as `nameplatePhotoKey`, also through the outbox (task 1.13b3b).
///
/// Pops with an [AddEquipmentResult] on success, `null` when cancelled.
///
/// Offline: the photo and then the unit are saved on the phone in that
/// order, and the unit is only sent once its photo has confirmed (the
/// server rejects a nameplate key that is not a confirmed photo on this
/// job). A server rejection leaves everything entered on screen.
class AddEquipmentSheet extends ConsumerStatefulWidget {
  const AddEquipmentSheet({super.key, required this.jobId});

  final String jobId;

  @override
  ConsumerState<AddEquipmentSheet> createState() => _AddEquipmentSheetState();
}

enum _Step { photo, details }

const List<String> _quickTypes = [
  'AC unit',
  'Furnace',
  'Heat pump',
  'Air handler',
];
const int _maxFieldLength = 80; // matches the API's max for these fields
const int _maxNotesLength = 2000; // matches the API's max for notes

/// The rules both add-unit forms share. Returns the problem, or null.
String? _unitProblem({
  required String type,
  required String make,
  required String model,
  required String serialNumber,
}) {
  final required = [type.trim(), make.trim(), model.trim()];
  if (required.any((value) => value.isEmpty)) {
    return 'Type, make and model are required.';
  }
  if ([
    ...required,
    serialNumber.trim(),
  ].any((value) => value.length > _maxFieldLength)) {
    return 'Keep each entry under $_maxFieldLength characters.';
  }
  return null;
}

class _AddEquipmentSheetState extends ConsumerState<AddEquipmentSheet> {
  final _picker = ImagePicker();
  final _typeController = TextEditingController();
  final _makeController = TextEditingController();
  final _modelController = TextEditingController();
  final _serialController = TextEditingController();

  _Step _step = _Step.photo;
  Uint8List? _pickedBytes;
  String? _pickedMimeType;
  String? _pickedPath;

  /// Storage key of the photo the backend confirmed on this job. Kept across
  /// failed saves so a retry never uploads the photo twice.
  String? _photoKey;

  /// Queue key of the nameplate photo while it is still waiting to send
  /// (offline). The unit save depends on it; see
  /// [TechnicianWrites.addEquipment].
  String? _queuedPhotoKey;

  String get _jobLabel => outboxJobLabel(
    ref.read(technicianJobProvider(widget.jobId)).valueOrNull?.value,
  );

  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _typeController.dispose();
    _makeController.dispose();
    _modelController.dispose();
    _serialController.dispose();
    super.dispose();
  }

  bool _isConnectionProblem(Object error) =>
      error is TimeoutException || error is http.ClientException;

  String _describe(Object error, {required String nothingSaved}) {
    if (error is ApiException) return error.message;
    if (_isConnectionProblem(error)) {
      return 'No connection. $nothingSaved What you entered is kept here — '
          'try again when you have signal.';
    }
    return 'Something went wrong. $nothingSaved Please try again.';
  }

  Future<void> _pick(ImageSource source) async {
    final file = await _picker.pickImage(
      source: source,
      maxWidth: 2000,
      imageQuality: 85,
    );
    if (file == null) return;
    final mimeType =
        mimeTypeForImagePath(file.path) ?? mimeTypeForImagePath(file.name);
    if (mimeType == null) {
      if (!mounted) return;
      setState(
        () => _error = 'Unsupported image format. Use JPEG, PNG, or WebP.',
      );
      return;
    }
    final bytes = await file.readAsBytes();
    if (!mounted) return;
    setState(() {
      _pickedBytes = bytes;
      _pickedMimeType = mimeType;
      _pickedPath = file.path;
      _error = null;
    });
  }

  Future<void> _uploadPhoto() async {
    final bytes = _pickedBytes;
    final mimeType = _pickedMimeType;
    final path = _pickedPath;
    if (bytes == null || mimeType == null || path == null || _busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      // Task 1.13b3b: through the outbox, like the evidence screen. Online
      // the photo confirms right away and its storage key comes back; with
      // no signal it is saved on the phone and the unit save queues behind
      // it. Deliberately NOT invalidating the job provider here: that
      // would put the whole job screen into its loading state underneath
      // this open sheet. The nameplate photo is kind OTHER, so it does not
      // affect the before/after photo rules.
      final result = await ref
          .read(technicianWritesProvider)
          .addPhoto(
            jobId: widget.jobId,
            jobLabel: _jobLabel,
            sourcePath: path,
            mimeType: mimeType,
            kind: 'OTHER',
            sizeBytes: bytes.length,
            caption: 'Equipment nameplate',
          );
      if (!mounted) return;
      switch (result) {
        case OutboxSent(:final response):
          if (response is! String || response.isEmpty) {
            throw StateError('Confirmed photo has no storage key');
          }
          setState(() {
            _photoKey = response;
            _queuedPhotoKey = null;
            _step = _Step.details;
          });
        case OutboxQueued(:final item):
          setState(() {
            _photoKey = null;
            _queuedPhotoKey = item.key;
            _step = _Step.details;
          });
        case OutboxFailed(:final item):
          setState(
            () => _error = item.failureReason == OutboxFailureReason.fileMissing
                ? kPhotoMissingMessage
                : kFailedUpdateMessage,
          );
      }
    } catch (e) {
      if (mounted) {
        setState(
          () => _error = _describe(
            e,
            nothingSaved: 'The photo was not uploaded.',
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  // Retaking or skipping after a photo was queued leaves that photo in the
  // queue: it still lands on the job when signal returns, exactly as an
  // already-uploaded photo stays on the job today. It just stops being
  // this unit's nameplate photo.
  void _skipPhoto() => setState(() {
    _photoKey = null;
    _queuedPhotoKey = null;
    _pickedBytes = null;
    _pickedMimeType = null;
    _pickedPath = null;
    _error = null;
    _step = _Step.details;
  });

  void _retakePhoto() => setState(() {
    _photoKey = null;
    _queuedPhotoKey = null;
    _pickedBytes = null;
    _pickedMimeType = null;
    _pickedPath = null;
    _error = null;
    _step = _Step.photo;
  });

  String? _validate() => _unitProblem(
    type: _typeController.text,
    make: _makeController.text,
    model: _modelController.text,
    serialNumber: _serialController.text,
  );

  Future<void> _save() async {
    if (_busy) return;
    final problem = _validate();
    if (problem != null) {
      setState(() => _error = problem);
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    final label =
        '${_makeController.text.trim()} ${_modelController.text.trim()}'.trim();
    try {
      final result = await ref
          .read(technicianWritesProvider)
          .addEquipment(
            jobId: widget.jobId,
            jobLabel: _jobLabel,
            type: _typeController.text,
            make: _makeController.text,
            model: _modelController.text,
            serialNumber: _serialController.text,
            nameplatePhotoKey: _photoKey,
            nameplatePhotoItemKey: _queuedPhotoKey,
          );
      if (!mounted) return;
      switch (result) {
        case OutboxSent(:final response):
          Navigator.of(context).pop(
            AddEquipmentResult(
              unit: response is Map<String, dynamic>
                  ? Equipment.fromJson(response)
                  : null,
              label: label,
            ),
          );
        case OutboxQueued():
          Navigator.of(
            context,
          ).pop(AddEquipmentResult(queued: true, label: label));
        case OutboxFailed(:final item):
          setState(
            () => _error =
                item.failureReason == OutboxFailureReason.dependencyFailed
                ? 'The nameplate photo could not be sent, so the unit was '
                      'not saved. Retake the photo, or save the unit without '
                      'it.'
                : kFailedUpdateMessage,
          );
      }
    } catch (e) {
      if (mounted) {
        setState(
          () => _error = _describe(e, nothingSaved: 'The unit was not saved.'),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => _SheetFrame(
    busy: _busy,
    children: _step == _Step.photo ? _photoStep() : _detailsStep(),
  );

  List<Widget> _photoStep() {
    final hasPhoto = _pickedBytes != null;
    return [
      Text(
        'Step 1 of 2',
        style: AeraTypography.label.copyWith(color: AeraColors.inkSoft),
      ),
      const SizedBox(height: 4),
      Text(
        'Photo of the nameplate',
        style: AeraTypography.h3.copyWith(fontSize: 18),
      ),
      const SizedBox(height: 6),
      Text(
        'Take a clear photo of the label on the unit. It is saved with this '
        'job.',
        style: AeraTypography.bodySm.copyWith(color: AeraColors.inkSoft),
      ),
      const SizedBox(height: 16),
      if (hasPhoto)
        ClipRRect(
          borderRadius: AeraRadii.borderMd,
          child: Image.memory(
            _pickedBytes!,
            height: 200,
            width: double.infinity,
            fit: BoxFit.cover,
          ),
        )
      else
        Container(
          height: 140,
          width: double.infinity,
          decoration: BoxDecoration(
            color: AeraColors.surfaceSubtle,
            borderRadius: AeraRadii.borderMd,
          ),
          child: const Center(
            child: Icon(
              Icons.photo_camera_outlined,
              size: 40,
              color: AeraColors.inkSoft,
            ),
          ),
        ),
      const SizedBox(height: 16),
      if (_error != null) _ErrorText(_error!),
      if (hasPhoto) ...[
        AeraButton(
          text: 'Use this photo',
          height: 56,
          isLoading: _busy,
          onPressed: _busy ? null : _uploadPhoto,
        ),
        const SizedBox(height: 10),
        AeraButton(
          text: 'Retake',
          height: 56,
          variant: AeraButtonVariant.outline,
          onPressed: _busy ? null : () => _pick(ImageSource.camera),
        ),
      ] else ...[
        AeraButton(
          text: 'Take photo',
          height: 56,
          icon: const Icon(Icons.camera_alt, size: 20, color: Colors.white),
          onPressed: _busy ? null : () => _pick(ImageSource.camera),
        ),
        const SizedBox(height: 10),
        AeraButton(
          text: 'Choose from gallery',
          height: 56,
          variant: AeraButtonVariant.outline,
          onPressed: _busy ? null : () => _pick(ImageSource.gallery),
        ),
      ],
      const SizedBox(height: 6),
      Center(
        child: TextButton(
          onPressed: _busy ? null : _skipPhoto,
          child: const Text('No nameplate photo — enter details'),
        ),
      ),
      Center(
        child: TextButton(
          onPressed: _busy ? null : () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
      ),
    ];
  }

  List<Widget> _detailsStep() {
    return [
      Text(
        'Step 2 of 2',
        style: AeraTypography.label.copyWith(color: AeraColors.inkSoft),
      ),
      const SizedBox(height: 4),
      Text('Confirm the unit', style: AeraTypography.h3.copyWith(fontSize: 18)),
      const SizedBox(height: 8),
      if (_photoKey != null || _queuedPhotoKey != null)
        Row(
          children: [
            const Icon(Icons.check_circle, size: 18, color: AeraColors.success),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                _photoKey != null
                    ? 'Nameplate photo saved to this job'
                    : 'Nameplate photo saved on your phone — it will send '
                          "when you're back online",
                style: AeraTypography.bodySm.copyWith(
                  color: AeraColors.inkSoft,
                ),
              ),
            ),
            TextButton(
              onPressed: _busy ? null : _retakePhoto,
              child: const Text('Retake'),
            ),
          ],
        )
      else
        Text(
          'No nameplate photo',
          style: AeraTypography.bodySm.copyWith(color: AeraColors.inkSoft),
        ),
      const SizedBox(height: 12),
      Wrap(
        spacing: 8,
        runSpacing: 8,
        children: [
          for (final label in _quickTypes)
            _TypeChip(
              label: label,
              isSelected:
                  _typeController.text.trim().toLowerCase() ==
                  label.toLowerCase(),
              onTap: _busy
                  ? null
                  : () => setState(() => _typeController.text = label),
            ),
        ],
      ),
      const SizedBox(height: 12),
      AeraTextField(
        label: 'Type (required)',
        hintText: 'e.g. AC unit',
        controller: _typeController,
        onChanged: (_) => setState(() {}),
      ),
      const SizedBox(height: 12),
      AeraTextField(
        label: 'Make (required)',
        hintText: 'e.g. Carrier',
        controller: _makeController,
      ),
      const SizedBox(height: 12),
      AeraTextField(
        label: 'Model (required)',
        hintText: 'e.g. 24ACC636A003',
        controller: _modelController,
      ),
      const SizedBox(height: 12),
      AeraTextField(
        label: 'Serial number (optional)',
        controller: _serialController,
      ),
      const SizedBox(height: 16),
      if (_error != null) _ErrorText(_error!),
      AeraButton(
        text: 'Save unit',
        height: 56,
        isLoading: _busy,
        onPressed: _busy ? null : _save,
      ),
      const SizedBox(height: 6),
      Center(
        child: TextButton(
          onPressed: _busy ? null : () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
      ),
    ];
  }
}

/// Bottom-sheet surface with a drag handle, shared by both add-unit sheets.
class _SheetFrame extends StatelessWidget {
  const _SheetFrame({required this.busy, required this.children});

  final bool busy;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;
    return PopScope(
      // Never lose an in-flight save to a stray back press.
      canPop: !busy,
      child: Container(
        decoration: const BoxDecoration(
          color: AeraColors.surface,
          borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
        ),
        padding: EdgeInsets.fromLTRB(20, 20, 20, 20 + bottomInset),
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Center(
                child: Container(
                  width: 40,
                  height: 4,
                  decoration: BoxDecoration(
                    color: AeraColors.line,
                    borderRadius: AeraRadii.borderFull,
                  ),
                ),
              ),
              const SizedBox(height: 16),
              ...children,
            ],
          ),
        ),
      ),
    );
  }
}

class _ErrorText extends StatelessWidget {
  const _ErrorText(this.message);

  final String message;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: Text(
      message,
      style: AeraTypography.bodySm.copyWith(color: AeraColors.danger),
    ),
  );
}

class _TypeChip extends StatelessWidget {
  const _TypeChip({
    required this.label,
    required this.isSelected,
    required this.onTap,
  });

  final String label;
  final bool isSelected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: AeraRadii.borderFull,
      child: Container(
        // 48px tall: usable with gloves.
        constraints: const BoxConstraints(minHeight: 48),
        padding: const EdgeInsets.symmetric(horizontal: 16),
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: isSelected ? AeraColors.accent : AeraColors.surface,
          borderRadius: AeraRadii.borderFull,
          border: Border.all(
            color: isSelected ? Colors.transparent : AeraColors.line,
          ),
        ),
        child: Text(
          label,
          style: AeraTypography.label.copyWith(
            color: isSelected ? Colors.white : AeraColors.ink,
            fontWeight: isSelected ? FontWeight.w700 : FontWeight.w500,
          ),
        ),
      ),
    );
  }
}

/// Office form for adding a unit to one of a customer's addresses: no photo
/// step, and the customer is fixed by the screen that opened it.
///
/// Pops with the created [Equipment] on success, `null` when cancelled.
class AddOfficeEquipmentSheet extends ConsumerStatefulWidget {
  const AddOfficeEquipmentSheet({
    super.key,
    required this.customerId,
    required this.addresses,
  });

  final String customerId;

  /// This customer's service addresses; must not be empty.
  final List<ServiceAddress> addresses;

  @override
  ConsumerState<AddOfficeEquipmentSheet> createState() =>
      _AddOfficeEquipmentSheetState();
}

class _AddOfficeEquipmentSheetState
    extends ConsumerState<AddOfficeEquipmentSheet> {
  final _typeController = TextEditingController();
  final _makeController = TextEditingController();
  final _modelController = TextEditingController();
  final _serialController = TextEditingController();
  final _installDateController = TextEditingController();
  final _notesController = TextEditingController();

  late String? _addressId = widget.addresses.length == 1
      ? widget.addresses.single.id
      : null;
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _typeController.dispose();
    _makeController.dispose();
    _modelController.dispose();
    _serialController.dispose();
    _installDateController.dispose();
    _notesController.dispose();
    super.dispose();
  }

  Future<void> _pickInstallDate() async {
    final today = DateTime.now();
    final picked = await showDatePicker(
      context: context,
      initialDate: DateTime.tryParse(_installDateController.text) ?? today,
      firstDate: DateTime(1950),
      lastDate: today,
      // Installs are often years back: start from the year list.
      initialDatePickerMode: DatePickerMode.year,
    );
    if (picked == null || !mounted) return;
    setState(
      () =>
          _installDateController.text = DateFormat('yyyy-MM-dd').format(picked),
    );
  }

  String? _validate() {
    if (_addressId == null) return 'Choose a service address.';
    if (_notesController.text.trim().length > _maxNotesLength) {
      return 'Keep notes under $_maxNotesLength characters.';
    }
    return _unitProblem(
      type: _typeController.text,
      make: _makeController.text,
      model: _modelController.text,
      serialNumber: _serialController.text,
    );
  }

  Future<void> _save() async {
    if (_busy) return;
    final problem = _validate();
    if (problem != null) {
      setState(() => _error = problem);
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final unit = await ref
          .read(equipmentRepositoryProvider)
          .createForCustomer(
            widget.customerId,
            serviceAddressId: _addressId!,
            type: _typeController.text,
            make: _makeController.text,
            model: _modelController.text,
            serialNumber: _serialController.text,
            installDate: _installDateController.text,
            notes: _notesController.text,
          );
      if (!mounted) return;
      ref.invalidate(customerEquipmentProvider(widget.customerId));
      Navigator.of(context).pop(unit);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        // A lost connection can hide a save that did reach the server, so
        // this does not claim that nothing was saved.
        _error = e is ApiException
            ? e.message
            : 'Could not confirm the save. What you entered is kept here. '
                  "Check the customer's units before trying again.";
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return _SheetFrame(
      busy: _busy,
      children: [
        Text('Add unit', style: AeraTypography.h3.copyWith(fontSize: 18)),
        const SizedBox(height: 12),
        Text(
          'Service address (required)',
          style: AeraTypography.label.copyWith(
            color: AeraColors.inkSoft,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 6),
        DropdownButtonFormField<String>(
          initialValue: _addressId,
          isExpanded: true,
          hint: const Text('Choose an address'),
          decoration: InputDecoration(
            border: OutlineInputBorder(borderRadius: AeraRadii.borderMd),
          ),
          items: [
            for (final address in widget.addresses)
              DropdownMenuItem(
                value: address.id,
                child: Text(
                  '${address.label} · ${address.formatted}',
                  overflow: TextOverflow.ellipsis,
                ),
              ),
          ],
          onChanged: _busy ? null : (value) => _addressId = value,
        ),
        const SizedBox(height: 12),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            for (final label in _quickTypes)
              _TypeChip(
                label: label,
                isSelected:
                    _typeController.text.trim().toLowerCase() ==
                    label.toLowerCase(),
                onTap: _busy
                    ? null
                    : () => setState(() => _typeController.text = label),
              ),
          ],
        ),
        const SizedBox(height: 12),
        AeraTextField(
          label: 'Type (required)',
          hintText: 'e.g. AC unit',
          controller: _typeController,
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: 12),
        AeraTextField(
          label: 'Make (required)',
          hintText: 'e.g. Carrier',
          controller: _makeController,
        ),
        const SizedBox(height: 12),
        AeraTextField(
          label: 'Model (required)',
          hintText: 'e.g. 24ACC636A003',
          controller: _modelController,
        ),
        const SizedBox(height: 12),
        AeraTextField(
          label: 'Serial number (optional)',
          controller: _serialController,
        ),
        const SizedBox(height: 12),
        AeraTextField(
          label: 'Install date (optional)',
          hintText: 'Choose a date',
          controller: _installDateController,
          readOnly: true,
          onTap: _busy ? null : _pickInstallDate,
          suffixIcon: _installDateController.text.isEmpty
              ? const Icon(Icons.calendar_today_outlined, size: 18)
              : IconButton(
                  tooltip: 'Clear install date',
                  icon: const Icon(Icons.close, size: 18),
                  onPressed: _busy
                      ? null
                      : () => setState(_installDateController.clear),
                ),
        ),
        const SizedBox(height: 12),
        AeraTextField(
          label: 'Notes (optional)',
          controller: _notesController,
          maxLines: 3,
        ),
        const SizedBox(height: 16),
        if (_error != null) _ErrorText(_error!),
        AeraButton(
          text: 'Save unit',
          height: 56,
          isLoading: _busy,
          onPressed: _busy ? null : _save,
        ),
        const SizedBox(height: 6),
        Center(
          child: TextButton(
            onPressed: _busy ? null : () => Navigator.of(context).pop(),
            child: const Text('Cancel'),
          ),
        ),
      ],
    );
  }
}
