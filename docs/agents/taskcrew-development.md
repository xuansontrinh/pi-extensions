# Developing TaskCrew

When Pi loads TaskCrew from the checkout you are editing, restart Pi after changing the communication protocol between the runner and its child extension. A running parent can retain the old protocol while new children load the updated code, causing helpers to hang.
